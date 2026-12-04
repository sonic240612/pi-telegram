/**
 * The bridge: owns the Telegram connection, pairs chats, routes inbound updates to pi,
 * and implements the Hub interface that the mirror and command layers build on.
 */
import { randomBytes, randomInt } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configPath, loadConfig, mergeSwitchesFrom, NOTICE_TTL_MS, resolveToken, saveConfig, writeConfigNow, type TelegramChatRecord, type TelegramConfig } from "./config.ts";
import { beat, claim, describeOwner, holderAlive, LEASE_HEARTBEAT_MS, LEASE_TTL_MS, readState, release, sameWindow, windowId, type BridgeOwner, type BridgeSession } from "./lease.ts";
import { CommandLayer, THINKING_LEVELS, TELEGRAM_MENU, errorMessage } from "./commands.ts";
import { DraftManager } from "./draft.ts";
import { GoalView, type FocusState, type GoalSnapshot } from "./goal.ts";
import { QuestionnaireBridge, type EventBusLike } from "./questions.ts";
import { escapeHtml, formatBytes, formatCount, redactSecrets, registerSecret, scrubKnownSecrets, splitLongLine, tgDebug, toHtmlChunks, truncate } from "./format.ts";
import type { CallbackAction, CallbackEntry, Hub, ModelLike, SendOptions, ShellResult, SessionInfoLike } from "./hub.ts";
import { CALLBACK_PREFIX, stripCallbackPrefix } from "./hub.ts";
import type { Lang, Localized } from "./i18n.ts";
import { L, langFromTelegramCode, pick, render } from "./i18n.ts";
import { OutboundMirror } from "./mirror.ts";
import { listPromptEntries, listSessions } from "./session-index.ts";
import type { SessionSummary } from "./session-index.ts";
import { TelegramBot, TelegramError, sleep, type TgCallbackQuery, type TgInlineKeyboardButton, type TgMessage, type TgUpdate } from "./telegram.ts";

const COMMAND_RE = /^\/([A-Za-z0-9_-]+)(?:@[A-Za-z0-9_]+)?([\s\S]*)$/;
const CODE_RE = /(?<!\d)(\d{4,6})(?!\d)/;
const PAIRING_TTL_MS = 15 * 60 * 1000;
const TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TOKENS = 400;
/**
 * A pairing code is the only thing between a stranger who found the bot and a pi session that can
 * run bash. Six CSPRNG digits, at most a few guesses before the code rotates and the chat is put in
 * a cooldown, and the operator hears about it.
 */
const PAIR_CODE_RANGE: [number, number] = [100_000, 1_000_000];
const PAIR_MAX_ATTEMPTS = 5;
const PAIR_COOLDOWN_MS = 5 * 60 * 1000;
/** Flood control per chat (tokens, refilled per minute) — a flood would cost the bot its quota. */
const PAIRED_BUDGET = { capacity: 60, refillPerMin: 60 };
const UNPAIRED_BUDGET = { capacity: 10, refillPerMin: 4 };
/** One Telegram message can be 4096 chars; beyond this it becomes a file, not a prompt. */
const MAX_INBOUND_TEXT = 12_000;
/** A declared attachment bigger than this is not downloaded. */
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const ECHO_TTL_MS = 120_000;
/** How long to wait for pi to start a run after a Telegram prompt before telling the chat. */
const PROMPT_WATCHDOG_MS = 8000;
/**
 * The live “이번 턴” board shares a chat with the streaming answer draft, and Telegram only tolerates
 * about one edit per second per chat — so the board edits more slowly than the answer does.
 */
const ACTIVITY_EDIT_INTERVAL_MS = 2500;
const THINKING_LEVEL_VALUES = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

type TextPart = { type: "text"; text: string };
type ImagePart = { type: "image"; data: string; mimeType: string };

interface PendingChat {
	chatId: number;
	code: string;
	label: string;
	createdAt: number;
	userId?: number;
	/** Wrong pairing codes from this chat, and the cooldown they bought it. */
	attempts?: number;
	cooldownUntil?: number;
}

export class TelegramBridge implements Hub {
	/** Session replacement (new / resume / fork / reload) re-creates the extension, so several
	 *  bridges can exist in one process. Every debug line is tagged with the instance. */
	static instances = 0;
	/** The newest bridge alive in this process — the only one allowed to hold the lease. */
	static newestInstance = 0;
	readonly instanceId: number;

	readonly cfg: TelegramConfig;
	readonly pi: ExtensionAPI;

	bot?: TelegramBot;

	private readonly drafts: DraftManager;
	/** One live tool board per chat (detail level 1), kept separate from the answer draft. */
	private readonly activity: DraftManager;
	private readonly commands: CommandLayer;
	private readonly mirror: OutboundMirror;
	/** Questionnaires other extensions ask (rpiv-ask-user-question), mirrored into the chats. */
	private readonly questions: QuestionnaireBridge;
	/** What pi-goal-x is chasing, read off the session record. */
	private readonly goalView = new GoalView();
	/** A dialog only pi's terminal can answer — worth saying out loud instead of going quiet. */
	private waitingOnTerminal: { kind: string; title?: string; timer?: ReturnType<typeof setTimeout> } | undefined;

	private pollAbort?: AbortController;
	private pollLoop?: Promise<void>;
	private startedAt = Date.now();
	private eventCtx?: ExtensionContext;

	private tokens = new Map<string, CallbackEntry>();
	private questionSeq = 0;
	/** Per-chat inbound allowance, so neither a stranger nor a script can flood the bridge. */
	private inboundBudget = new Map<number, { tokens: number; at: number; warnedAt?: number }>();
	private echoes = new Map<string, number>();
	private pending = new Map<number, PendingChat>();
	private chatTitles = new Map<number, string>();
	/** What Telegram says each chat is: private, group, supergroup, channel. Decides who may speak. */
	private chatTypes = new Map<number, "private" | "group" | "supergroup" | "channel">();
	/** One-off notices, so a policy refusal does not become a reply to every message. */
	private lastNotice = new Map<string, number>();
	/** When telegram.json was last re-read for its switches. */
	private lastSwitchRead = 0;
	/** Language Telegram reports for each chat's user, kept even before that chat is paired. */
	private seenLang = new Map<number, Lang>();

	private disabled = false;
	/**
	 * One token, one poller, and pi does not know that. Sessions settle it in telegram-lease.json next
	 * to the token: whoever holds it polls, the rest open quiet and say so. The owner is the process, so
	 * a /reload or /new inside this window keeps the bridge instead of tripping over itself.
	 */
	private readonly leaseFile = join(dirname(configPath()), "telegram-lease.json");
	private readonly me: BridgeOwner = {
		owner: windowId(process.pid, hostname()),
		token: randomBytes(6).toString("base64url"),
		pid: process.pid,
		host: hostname(),
		cwd: process.cwd(),
		label: "",
		since: Date.now(),
		heartbeat: Date.now(),
	};
	private leaseTimer: NodeJS.Timeout | undefined;
	private holdsBridge = false;
	private userTurnedOff = false;
	private conflictWarnAt = 0;
	/** In-flight teardown, so a session_start that races a shutdown reconnects instead of doing nothing. */
	private stopping?: Promise<void>;
	/** True from the moment a stop begins until it is done: what the light and the roster report. */
	private stoppingNow = false;
	/** True once pi replaced this session; the bridge instance is a zombie and must not write notices. */
	private replacedSession = false;
	/** Last internal failure, shown by /status and reported to the chats once per message. */
	lastError?: string;

	/**
	 * A prompt pi refuses to run (no model, no provider key, rejected input) produces no transcript
	 * event at all — Telegram would just sit there. Watch for that case and say so.
	 */
	private promptWatch?: { chatId: number; startedAt: number; timer: ReturnType<typeof setTimeout> };
	/** Latency bookkeeping: when the bot connected, when a prompt was handed to pi, how long pi took to start. */
	private connectedAt = 0;
	private lastPromptAt?: number;
	private turnDelays: number[] = [];
	/**
	 * pi throws "Cannot submit a prompt while compaction is in progress" for any prompt sent while it is
	 * compacting or summarizing a branch, and that error is swallowed by pi's runtime, so the message
	 * would simply vanish. Hold those prompts here instead (pi's own terminal does the same thing).
	 */
	private contextBusy = false;
	private compactingAt = 0;
	private heldPrompts: { chatId: number; text: string; content: string | (TextPart | ImagePart)[] }[] = [];
	private menuServed: string[] = [];
	private menuShadowed = false;
	private lastErrorShownAt = new Map<string, number>();

	private actionSeq = 0;
	private pendingActions = new Map<string, (ctx: ExtensionCommandContext) => Promise<void>>();
	private actionSettlers = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
	/**
	 * Update handlers run per chat, not inline in the poll loop: one chat waiting on a slow pi
	 * action (a keyboard tap that runs /compact, or a pi dialog nobody answers) must not stall
	 * the whole bridge — pi can also dispose this session mid-action and re-create the extension.
	 */
	private chatQueues = new Map<string, Promise<void>>();
	private inFlight = new Set<Promise<void>>();

	constructor(pi: ExtensionAPI) {
		this.instanceId = ++TelegramBridge.instances;
		TelegramBridge.newestInstance = this.instanceId;
		this.pi = pi;
		this.cfg = loadConfig();
		this.drafts = new DraftManager(() => this.bot);
		this.activity = new DraftManager(() => this.bot, ACTIVITY_EDIT_INTERVAL_MS);
		this.commands = new CommandLayer(this);
		this.mirror = new OutboundMirror(this, this.drafts, this.activity);
		this.questions = new QuestionnaireBridge(this);
	}

	/**
	 * Connected for reporting purposes. A bridge that is mid-stop is already off as far as a
	 * person is concerned — waiting out the in-flight long poll should not make /telegram off
	 * look like it did nothing.
	 */
	private get connectedNow(): boolean {
		return Boolean(this.bot) && !this.stoppingNow && !this.stopping;
	}

	/** Debug lines are tagged per bridge instance: replacement leaves more than one alive. */
	private dbg(...parts: unknown[]): void {
		tgDebug(`bridge#${this.instanceId}`, ...parts);
	}

	// ------------------------------------------------------------------ wiring

	install(): void {
		this.mirror.register(this.pi);
		// pi's extension event bus is how another extension's questionnaire reaches us without touching it.
		const bus = (this.pi as unknown as { events?: EventBusLike }).events;
		if (bus && typeof bus.on === "function" && typeof bus.emit === "function") this.questions.register(bus);
		else this.dbg("no extension event bus — ask-user-question bridging is off");
		this.registerPiCommands();
		this.registerTools();
		this.captureContext();
		this.pi.on("session_start", (_event, ctx) => {
			this.dbg("session_start");
			this.eventCtx = ctx;
			this.restoreGoal(ctx);
			this.refreshStatus();
			// a shutdown for the previous session may still be unwinding; reconnect once it has settled
			if (this.stopping) {
				void this.stopping
					.catch(() => undefined)
					.then(() => {
						if (!this.bot && !this.disabled) void this.autoStart();
					});
				return;
			}
			if (!this.bot) void this.autoStart();
		});
		this.pi.on("session_shutdown", (event) => {
			// new / resume / fork / reload tear this session down and re-run the extension, so a new
			// bridge instance takes over. Stop quietly (no "stopped" notice) and let it reconnect.
			const replaced = event.reason === "new" || event.reason === "resume" || event.reason === "fork" || event.reason === "reload";
			this.dbg("session_shutdown", event.reason, "replaced:", replaced);
			if (replaced) this.replacedSession = true;
			return this.stop("pi session closed", replaced).then(() => undefined);
		});
		// Safety net so an internal marker never reaches the model if /tgexec is unavailable.
		this.pi.on("input", (event) => {
			if (event.source === "extension" && /^\/tgexec\s/.test(event.text)) return { action: "handled" as const };
			return undefined;
		});
	}

	private captureContext(): void {
		const remember = <T,>(_event: T, ctx: ExtensionContext) => {
			this.eventCtx = ctx;
		};
		this.pi.on("agent_start", () => this.clearPromptWatch("run started"));
		// Compaction can outlast the watchdog window; a prompt waiting behind it is not a stall.
		this.pi.on("session_before_compact", (event) => {
			this.contextBusy = true;
			this.compactingAt = Date.now();
			this.clearPromptWatch("compacting");
			this.dbg("compaction started", event.reason);
			// Fire and forget: this handler must not return a compaction result, and a slow chat
			// must never hold up pi's own compaction.
			void this.announceCompaction(event.reason, event.willRetry).catch(() => undefined);
		});
		this.pi.on("session_compact", (event) => {
			void this.announceCompactionDone(event.compactionEntry, event.reason).catch(() => undefined);
			this.releaseContextBusy("compacted");
		});
		this.pi.on("session_compact_failed", (event) => {
			void this.announceCompactionFailed(event).catch(() => undefined);
			this.releaseContextBusy(event.aborted ? "compaction aborted" : `compaction failed: ${event.errorMessage ?? "?"}`);
		});
		this.pi.on("turn_start", remember);
		this.pi.on("model_select", remember);
		this.pi.on("session_info_changed", remember);
		this.pi.on("session_tree", remember);
		this.pi.on("agent_end", remember);
		// Extensions that block on pi's terminal dialogs leave a phone user staring at silence; say so.
		this.pi.on("ui_prompt_start", (event) => this.noteTerminalDialog(event));
		this.pi.on("ui_prompt_end", () => this.clearTerminalDialog());
	}

	/**
	 * pi-goal-x keeps its goal record in its own files, but the task tools hand that record back in
	 * their tool-result `details` and its focus entry rides the session — both are ours to read, so a
	 * fresh bridge after /resume or /fork still knows what the session is chasing.
	 */
	private restoreGoal(ctx: ExtensionContext): void {
		try {
			const goal = this.goalView.restore(ctx.sessionManager.getBranch());
			this.dbg("goal restore", goal ? `${goal.id} ${goal.status}` : "none");
		} catch (error) {
			this.dbg("goal restore failed", error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * An extension dialog rendered in pi's terminal (select/confirm/input/editor/custom) has no
	 * Telegram equivalent unless the extension publishes it — so the run just goes quiet. Say what is
	 * waiting instead. Delayed on purpose: a questionnaire that arrives on the bus a moment later
	 * renders proper buttons, and two notices for one wait would be noise.
	 */
	private noteTerminalDialog(event: { kind: string; title?: string }): void {
		this.clearTerminalDialog();
		if (this.questions.openCount() > 0) return;
		const waiting = { kind: event.kind, ...(event.title ? { title: event.title } : {}) };
		this.waitingOnTerminal = waiting;
		const timer = setTimeout(() => {
			if (!this.waitingOnTerminal || this.waitingOnTerminal !== waiting) return;
			if (this.questions.openCount() > 0 || this.cfg.verbosity < 1) return;
			void this.broadcast(
				(lang) =>
					`⏸️ <i>${pick(lang, "pi가 터미널에서 답을 기다려요", "pi is waiting for an answer at the terminal")} (${escapeHtml(waiting.kind)}${waiting.title ? ` · ${escapeHtml(truncate(waiting.title, 80))}` : ""}) — ${pick(lang, "이 대화상자는 pi 앞에서 답해야 해요.", "this dialog has to be answered in front of pi.")}</i>`,
				{ markdown: false },
			).catch(() => undefined);
		}, 1500);
		timer.unref?.();
		this.waitingOnTerminal = { ...waiting, timer };
	}

	private clearTerminalDialog(): void {
		if (this.waitingOnTerminal?.timer) clearTimeout(this.waitingOnTerminal.timer);
		this.waitingOnTerminal = undefined;
	}

	private registerPiCommands(): void {
		this.pi.registerCommand("tgexec", {
			description: "(internal) run a Telegram-queued pi action with a fresh command context",
			handler: async (args, ctx) => {
				const id = args.trim();
				this.eventCtx = ctx;
				const run = this.pendingActions.get(id);
				this.pendingActions.delete(id);
				this.dbg("/tgexec handler", id, "known:", Boolean(run), "idle:", ctx.isIdle());
				if (!run) return;
				const settler = this.actionSettlers.get(id);
				this.actionSettlers.delete(id);
				try {
					await run(ctx);
					this.dbg("/tgexec action finished", id);
					settler?.resolve();
				} catch (error) {
					this.dbg("/tgexec action threw", id, error instanceof Error ? error.message : String(error));
					settler?.reject(error instanceof Error ? error : new Error(String(error)));
				}
			},
		});

		this.pi.registerCommand("telegram", {
			description: "Telegram bridge: on/off/who, status, start/stop, token, pairing",
			getArgumentCompletions: (prefix) =>
				["on", "off", "who", "status", "start", "stop", "restart", "token", "pair", "add", "chats", "verbose"]
					.map((value) => ({ value, label: `telegram ${value}` }))
					.filter((item) => item.value.startsWith(prefix)),
			handler: async (args, ctx) => {
				this.eventCtx = ctx;
				const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
				switch (sub) {
					case "on":
						if (rest[0]) this.setToken(rest[0]);
						await this.takeOver();
						return;
					case "off":
						await this.turnOff();
						this.notifyUi(
							ctx,
							pick(this.defaultLang(), "telegram: 이 세션은 텔레그램과 연결을 끊었어요 — 다른 열린 세션이 이어받을 수 있어요", "telegram: this window disconnected — another open window may take the bridge over"),
							"info",
						);
						return;
					case "who":
						this.notifyUi(ctx, this.rosterLine(), "info");
						return;
					case "status":
						this.notifyUi(ctx, this.statusLine(), "info");
						this.refreshStatus();
						return;
					case "start":
						if (rest[0]) this.setToken(rest[0]);
						await this.connect();
						return;
					case "restart":
						if (rest[0]) this.setToken(rest[0]);
						await this.restartBridge();
						return;
					case "stop":
						await this.disconnect();
						return;
					case "token":
						if (!rest[0]) {
							this.notifyUi(ctx, "usage: /telegram token <bot-token>", "warning");
							return;
						}
						this.setToken(rest[0]);
						this.notifyUi(ctx, "token saved to ~/.pi/agent/telegram.json", "info");
						await this.start();
						return;
					case "pair":
						this.listPending(ctx);
						return;
					case "add": {
						const chatId = Number(rest[0]);
						if (!Number.isFinite(chatId)) {
							this.notifyUi(ctx, "usage: /telegram add <chatId>", "warning");
							return;
						}
						this.addChat(chatId, this.chatTitles.get(chatId) ?? `chat ${chatId}`);
						this.notifyUi(ctx, `paired ${chatId}`, "info");
						return;
					}
					case "chats":
						this.notifyUi(ctx, this.chatsSummary() ?? "no paired chats", "info");
						return;
					case "verbose": {
						const level = Number(rest[0]);
						if (level === 0 || level === 1 || level === 2) {
							this.cfg.verbosity = level;
							this.save();
							this.notifyUi(ctx, `telegram detail level ${level}`, "info");
						} else this.notifyUi(ctx, "usage: /telegram verbose <0|1|2>", "warning");
						return;
					}
					default:
						this.notifyUi(ctx, "usage: /telegram on|off|who · status|start|stop|restart|token|pair|add|chats|verbose", "info");
				}
			},
		});

		this.pi.registerCommand("telegram-setup", {
			description: "Save a Telegram bot token (from @BotFather) and connect",
			handler: async (args, ctx) => {
				this.eventCtx = ctx;
				const token = args.trim().split(/\s+/)[0];
				if (!token) {
					this.notifyUi(ctx, "usage: /telegram-setup <bot-token>", "warning");
					return;
				}
				this.setToken(token);
				await this.start();
			},
		});

		this.pi.registerCommand("telegram-pair", {
			description: "Approve a pending Telegram chat (/telegram-pair [code])",
			handler: async (args, ctx) => {
				this.eventCtx = ctx;
				const code = args.trim().replace(/\D/g, "");
				const pending = [...this.pending.values()];
				if (!code) {
					this.listPending(ctx);
					return;
				}
				const match = pending.find((entry) => entry.code === code);
				if (!match) {
					this.notifyUi(ctx, `no pending chat with code ${code}`, "warning");
					this.listPending(ctx);
					return;
				}
				this.approvePending(match);
				this.notifyUi(ctx, `paired ${match.label} (${match.chatId})`, "info");
				await this.sendHtml(match.chatId, L("✅ pairing approved — 텍스트는 이제 pi 프롬프트로 바로 전달됩니다.\n/help 로 명령어를 볼 수 있어요.", "✅ pairing approved — your messages are pi prompts from here on.\n/help lists the commands.")).catch(() => undefined);
			},
		});

		this.pi.registerCommand("telegram-chats", {
			description: "List paired Telegram chats",
			handler: async (_args, ctx) => {
				this.eventCtx = ctx;
				this.notifyUi(ctx, this.chatsSummary() ?? "no paired chats", "info");
			},
		});

		this.pi.registerCommand("telegram-verbose", {
			description: "Telegram output detail: 0 answers · 1 +tools · 2 full mirror",
			handler: async (args, ctx) => {
				this.eventCtx = ctx;
				const level = args.trim() === "" ? this.cfg.verbosity : Number(args.trim());
				if (level === 0 || level === 1 || level === 2) {
					this.cfg.verbosity = level;
					this.save();
					this.notifyUi(ctx, `telegram detail level ${level}`, "info");
				} else this.notifyUi(ctx, "usage: /telegram-verbose <0|1|2>", "warning");
			},
		});
	}

	private listPending(ctx: ExtensionContext): void {
		const pending = [...this.pending.values()];
		if (!pending.length) {
			this.notifyUi(ctx, 'no pending Telegram chats. Have someone send the bot any message, then approve here with "/telegram-pair <code>".', "info");
			return;
		}
		for (const entry of pending) this.notifyUi(ctx, `pending: ${entry.label} (${entry.chatId}) → code ${entry.code} — approve with /telegram-pair ${entry.code}`, "info");
	}

	private registerTools(): void {
		this.pi.registerTool({
			name: "telegram_send",
			label: "Telegram send",
			description: "Send a message, image, or file to the paired Telegram chats. Use it when the user asks for output on Telegram.",
			promptSnippet: "Push messages, images, and files to the user's Telegram chats",
			promptGuidelines: ["When the user is messaging from Telegram, push long output, images, and generated files with telegram_send."],
			parameters: Type.Object({
				text: Type.Optional(Type.String({ description: "Message text (markdown supported)" })),
				path: Type.Optional(Type.String({ description: "File to attach (absolute or working-directory relative)" })),
				caption: Type.Optional(Type.String({ description: "Caption for the attached file" })),
			}),
			execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
				const text = (params.text ?? "").trim();
				const target = (params.path ?? "").trim();
				if (!text && !target) return { content: [{ type: "text", text: "telegram_send: needs text or path" }], details: sendDetails(0) };
				let sent = 0;
				if (text) {
					await this.broadcast(text);
					sent = this.chats().length;
				}
				if (target) {
					const resolved = isAbsolute(target) ? target : join(ctx.cwd, target);
					if (!existsSync(resolved)) return { content: [{ type: "text", text: `telegram_send: file not found: ${resolved}` }], details: sendDetails(sent) };
					const data = Uint8Array.from(readFileSync(resolved));
					// Any file pi can read can leave this machine through this tool. Say so in the terminal.
					this.notifyUi(this.eventCtx, `telegram_send attached ${resolved} (${formatBytes(data.byteLength)}) to ${this.chats().length} chat(s)`, "info");
					for (const chatId of this.chats()) {
						try {
							await this.sendFile(chatId, data, basename(resolved), params.caption);
							sent += 1;
						} catch (error) {
							return { content: [{ type: "text", text: `telegram_send failed: ${errorMessage(error)}` }], details: sendDetails(sent, errorMessage(error)), isError: true };
						}
					}
				}
				return { content: [{ type: "text", text: `sent to ${sent} Telegram chat(s)` }], details: sendDetails(sent) };
			},
		});

		this.pi.registerTool({
			name: "telegram_ask",
			label: "Telegram ask",
			description: "Ask the Telegram user a question with tappable buttons and wait for their answer.",
			promptSnippet: "Ask the Telegram user a question with buttons and wait for the choice",
			parameters: Type.Object({
				question: Type.String({ description: "Question shown on Telegram" }),
				options: Type.Array(Type.String(), { description: "Choices rendered as buttons (max 12)" }),
				timeout_seconds: Type.Optional(Type.Number({ description: "Give up after this many seconds (default 600)" })),
			}),
			execute: async (_toolCallId, params, signal) => {
				const chats = this.chats();
				if (!chats.length) return { content: [{ type: "text", text: "telegram_ask: no paired chat" }], details: askDetails(false) };
				const options = params.options.slice(0, 12);
				const timeoutMs = Math.max(10, Math.min(3600, params.timeout_seconds ?? 600)) * 1000;
				const answer = await this.ask(chats[0], params.question, options, timeoutMs, signal);
				if (answer == null) return { content: [{ type: "text", text: "telegram_ask: no answer (timeout or cancelled)" }], details: askDetails(false) };
				return { content: [{ type: "text", text: answer }], details: askDetails(true, answer) };
			},
		});
	}

	private ask(chatId: number, question: string, options: string[], timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
		return new Promise((resolve) => {
			const questionId = `q${++this.questionSeq}`;
			let settled = false;
			const finish = (value: string | undefined) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				for (const [token, entry] of this.tokens) {
					if (entry.action.kind === "ask:answer" && entry.action.blob && (entry.action.blob as { questionId?: string }).questionId === questionId) this.tokens.delete(token);
				}
				resolve(value);
			};
			const rows: TgInlineKeyboardButton[][] = [];
			for (let index = 0; index < options.length; index += 2) {
				rows.push(
					options.slice(index, index + 2).map((option) => ({
						text: option.slice(0, 48),
						callback_data: this.createToken({ kind: "ask:answer", value: option, blob: { questionId } }, chatId, {
							resolve: (answer) => finish(answer),
						}),
					})),
				);
			}
			const timer = setTimeout(() => finish(undefined), timeoutMs);
			timer.unref?.();
			const onAbort = () => finish(undefined);
			signal?.addEventListener("abort", onAbort, { once: true });
			void this.sendHtml(chatId, `❓ ${escapeHtml(question)}`, { keyboard: rows }).catch(() => finish(undefined));
		});
	}

	// ------------------------------------------------------------ connection

	setToken(token: string): void {
		this.cfg.token = token.trim();
		writeConfigNow(this.cfg);
	}

	async start(opts: { force?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
		// A person typed /telegram off in this window. Nothing short of them typing `on` puts it back —
		// least of all a session event landing while the stop that turned it off is still unwinding.
		if (this.userTurnedOff && !opts.force) {
			this.notifyUi(this.eventCtx, "telegram bridge stays off in this session (/telegram on to take it back)", "info");
			return { ok: false, error: "turned off in this session" };
		}
		const token = resolveToken(this.cfg);
		if (!token) {
			this.notifyUi(this.eventCtx, "telegram: no token. run /telegram-setup <bot-token> or set TELEGRAM_BOT_TOKEN.", "warning");
			return { ok: false, error: "no token configured" };
		}
		// Everything this bridge writes to chats, files and stderr is scrubbed of the token from here on:
		// it travels in every request path, so it must never appear in a message we did not author.
		registerSecret(token);
		await this.stop(undefined, true);

		// Claiming comes after the old connection is gone — stopping hands the lease back, so claiming first would release it again.
		// Two pi windows, one bot token: only the session holding the lease may poll. `force` is what
		// /telegram on means — take it off the other window, which finds out and stands down.
		this.userTurnedOff = false;
		this.me.label = this.sessionLabel();
		const got = claim(this.leaseFile, this.me, opts.force);
		if (!got.ok) {
			this.startLeaseTick(); // waiting: take over if that window dies, and stay on the roster
			this.notifyUi(
				this.eventCtx,
				pick(
					this.defaultLang(),
					`telegram: 이 브리지는 다른 pi 세션이 사용 중이에요 — ${got.holder ? describeOwner(got.holder) : "another session"} · 이 창에서 쓰려면 /telegram on`,
					`telegram: another pi session holds this bridge — ${got.holder ? describeOwner(got.holder) : "another session"} · /telegram on takes it in this window`,
				),
				"warning",
			);
			return { ok: false, error: `held by ${got.holder ? describeOwner(got.holder) : "another pi session"}` };
		}
		this.holdsBridge = true;
		this.startLeaseTick();
		if (got.holder) {
			this.notifyUi(
				this.eventCtx,
				pick(
					this.defaultLang(),
					`telegram: 다른 pi 세션이 브리지를 쓰고 있었어요 — 이 세션으로 가져왔어요 (${describeOwner(got.holder)})`,
					`telegram: took this bridge from another pi session (${describeOwner(got.holder)})`,
				),
				"warning",
			);
		}
		// A replacement session builds this instance while the previous one is still writing config;
		// pick up whatever it persisted so no update is replayed and no notice is lost.
		this.adoptPersistedState();
		try {
			const bot = new TelegramBot(token);
			const me = await bot.getMe();
			this.connectedAt = Date.now();
			await this.registerMenu(bot);
			// A stop typed while we were still dialling has to win. Without this check the in-flight start
			// finishes a second later, opens the poll loop, and the phone sees a bridge that was just
			// switched off come back connected.
			if (this.stopping || this.stoppingNow) {
				this.dbg("start aborted: a stop landed while dialling");
				this.giveBack(true);
				this.stopLeaseTick();
				return { ok: false, error: "stopped while connecting" };
			}
			this.bot = bot;
			this.startedAt = Date.now();
			this.pollAbort = new AbortController();
			this.pollLoop = this.runPollLoop(this.pollAbort.signal);
			this.refreshStatus();
			if (this.cfg.announce) {
				await this.broadcast(
					(lang) => `🟢 <b>${escapeHtml(displayName(me))}</b> · ${pick(lang, "pi 연결됨", "connected to pi")}\n${this.cfg.chats.length} chat(s) · detail ${this.cfg.verbosity} · drafts ${this.cfg.streaming ? "on" : "off"}`,
					{ markdown: false },
				);
			}
			await this.flushPendingNotice();
			this.notifyUi(this.eventCtx, `telegram bridge connected as ${displayName(me)}`, "info");
			return { ok: true };
		} catch (error) {
			this.giveBack();
			this.notifyUi(this.eventCtx, `telegram start failed: ${errorMessage(error)}${error instanceof TelegramError && /unauthorized/i.test(error.message) ? " — check the token (/telegram token <new>)" : ""}`, "error");
			return { ok: false, error: errorMessage(error) };
		}
	}

	/** Take over update position and queued notices from a predecessor instance. */
	private adoptPersistedState(): void {
		const onDisk = loadConfig();
		if (typeof onDisk.offset === "number" && onDisk.offset > (this.cfg.offset ?? 0)) this.cfg.offset = onDisk.offset;
		if (onDisk.pendingNotice) this.cfg.pendingNotice = onDisk.pendingNotice;
	}

	/** Deliver a notice written by the instance that started a session replacement. */
	private async flushPendingNotice(): Promise<void> {
		const notice = this.cfg.pendingNotice;
		if (!notice) return;
		this.cfg.pendingNotice = undefined;
		writeConfigNow(this.cfg);
		if (Date.now() - notice.at > NOTICE_TTL_MS) return;
		await this.broadcast((lang) => (lang === "en" ? notice.en : notice.ko), { markdown: false, silent: true }).catch(() => undefined);
	}

	async stop(reason?: string, silent = false): Promise<void> {
		const task = this.stopInner(reason, silent);
		this.stopping = task;
		try {
			await task;
		} finally {
			this.stoppingNow = false;
			if (this.stopping === task) this.stopping = undefined;
		}
	}

	private async stopInner(reason?: string, silent = false): Promise<void> {
		this.stoppingNow = true;
		this.giveBack(!this.userTurnedOff);
		// A stopped bridge stops lobbying for the bridge. Without this, an instance whose session
		// was replaced would heartbeat, spot the free lease and reconnect itself over the live one.
		this.stopLeaseTick();
		this.dbg("stop", reason, "silent:", silent, "replaced:", this.replacedSession);
		// Put the light out first. The farewell broadcast and the in-flight long poll are both network
		// waits, and a person who typed /telegram off must not keep seeing 🟢 while those unwind.
		this.refreshStatus();
		this.clearPromptWatch("bridge stopped");
		this.clearTerminalDialog();
		// A questionnaire belonged to this session; leave dead buttons in the chats and they invite taps.
		this.questions.closeAll(L("pi 세션이 끝나면서 질문도 닫혔어요.", "the pi session ended, and the question closed with it."));
		// Say it while the bot is still reachable: a stop otherwise waits out the in-flight long poll,
		// and the phone keeps reading "connected" for up to 25 seconds after /telegram off.
		const bot = this.bot;
		if (bot && !silent && this.cfg.announce && reason) await this.broadcast(`🔴 bridge stopped · ${escapeHtml(reason)}`, { markdown: false }).catch(() => undefined);
		this.pollAbort?.abort();
		const loop = this.pollLoop;
		this.pollLoop = undefined;
		this.pollAbort = undefined;
		// Drop the light now. The in-flight long poll can take 25 s to unwind, and a window that just lost
		// the bridge (or was switched off) must look disconnected the moment the person acts on it.
		this.bot = undefined;
		this.refreshStatus();
		if (loop) await loop.catch(() => undefined);
		if (this.replacedSession) {
			// Actions waiting on the disposed session can never land; let those handlers unwind and
			// fail quietly instead of holding their chat queue for the full command timeout.
			for (const [id, settler] of this.actionSettlers) {
				this.pendingActions.delete(id);
				settler.resolve();
			}
			this.actionSettlers.clear();
		}
		// let in-flight chat handlers finish so their replies are not lost mid-action
		if (this.inFlight.size) {
			await Promise.race([Promise.allSettled([...this.inFlight]), sleep(3000)]);
			this.inFlight.clear();
		}
		this.mirror.stopTyping();
		this.mirror.stopActivityPulse();
		this.drafts.releaseAll();
		this.activity.releaseAll();
		this.refreshStatus();
	}

	/**
	 * Queue a chat notice for the bridge that will exist after a session replacement.
	 * /new, /resume and /fork dispose this pi session and re-create the extension, so the instance
	 * running the action is gone by the time the action lands — the fresh instance sends this.
	 */
	notifyAfterRestart(notice: Localized): number {
		const at = Date.now();
		// Both languages are written now, while they can still be rendered: the instance that reads this
		// file back knows which chat it is talking to, the one writing it did not.
		this.cfg.pendingNotice = { ko: render(notice, "ko"), en: render(notice, "en"), at };
		writeConfigNow(this.cfg);
		return at;
	}

	/** Drop a queued notice (the action failed before any session replacement happened). */
	clearPendingNotice(at?: number): void {
		// Once pi replaced the session this instance is a zombie: the notice belongs to the new one.
		if (this.replacedSession) return;
		const notice = this.cfg.pendingNotice;
		if (!notice || (at != null && notice.at !== at)) return;
		this.cfg.pendingNotice = undefined;
		writeConfigNow(this.cfg);
	}

	/**
	 * Tell the terminal something, without ever letting the telling be the thing that crashes pi. A ctx
	 * captured before a session replacement or a reload is invalid, and pi throws when it is used —
	 * losing a cosmetic notice is a much better outcome than losing the process.
	 */
	private notifyUi(ctx: { ui: { notify(message: string, severity?: "info" | "warning" | "error"): void } } | undefined, message: string, severity?: "info" | "warning" | "error"): void {
		try {
			ctx?.ui.notify(message, severity);
		} catch {
			/* stale ctx — the session moved on; keep stderr informed and carry on */
			this.dbg("dropped terminal notice:", message);
		}
	}

	/** --telegram-off: never connect automatically, but /telegram start still works. */
	disable(): void {
		this.disabled = true;
		if (this.bot) void this.stop("disabled by --telegram-off");
	}

	private async autoStart(): Promise<void> {
		if (this.disabled || !resolveToken(this.cfg)) return;
		// A session opening while another window already polls opens disconnected — that is what keeps the
		// 409 warning from scrolling past in the second window. Open a session when nothing holds the
		// bridge and this one takes it.
		await this.start({ force: false }).catch((error) => this.notifyUi(this.eventCtx, `telegram start failed: ${errorMessage(error)}`, "error"));
	}

	private sessionLabel(): string {
		return this.sessionName() || basename(process.cwd());
	}

	/** Heartbeat: keeps our line in the roster, notices a takeover, and takes over when it is free. */
	private startLeaseTick(): void {
		if (this.leaseTimer) return;
		this.leaseTimer = setInterval(() => void this.leaseTick().catch((error) => this.dbg("lease tick failed", errorMessage(error))), LEASE_HEARTBEAT_MS);
		this.leaseTimer.unref?.();
	}

	private stopLeaseTick(): void {
		if (this.leaseTimer) clearInterval(this.leaseTimer);
		this.leaseTimer = undefined;
	}

	private async leaseTick(): Promise<void> {
		if (this.stopping) return;
		// A bridge whose session is gone has no business in the roster at all: leave, and let the lease
		// expire with whoever is really still running.
		if (this.instanceId < TelegramBridge.newestInstance) {
			this.giveBack(true);
			this.stopLeaseTick();
			return;
		}
		this.me.label = this.sessionLabel();
		if (this.bot) {
			const state = beat(this.leaseFile, this.me, true);
			if (state.mine) return;
			if (!state.holder) {
				// Nobody live holds it — the record was replaced by something that has already exited (a
				// short-lived pi that started, claimed and quit), or cleared while this window was busy. The
				// person is still talking to this window, so take ourselves back rather than disconnect.
				this.dbg("lease taken over by something that is not running, reclaiming", state.gone ? state.gone.owner : "an empty lease");
				claim(this.leaseFile, this.me, true);
				this.holdsBridge = true;
				return;
			}
			// A live window has it, which now only happens when a person asked for it there. Polling
			// against it only trades 409s, so this window lets go and says who took it.
			this.holdsBridge = false;
			this.notifyUi(
				this.eventCtx,
				pick(
					this.defaultLang(),
					`telegram: 다른 pi 창이 이 봇을 가져갔어요 (${state.holder ? describeOwner(state.holder) : "?"} · 그 창에서 /telegram on을 누른 것) — 이 창은 연결을 끊어요 · 여기서 /telegram on으로 되찾기`,
					`telegram: another pi window took this bot (${state.holder ? describeOwner(state.holder) : "?"} — someone typed /telegram on there) — disconnecting this window · /telegram on here takes it back`,
				),
				"warning",
			);
			await this.stop(undefined, true);
			this.startLeaseTick();
			return;
		}
		// Not connected. Stay on the roster and keep answering /telegram who, but never reach for the
		// bridge by ourselves: not when the holder dies, not when the hold expires. Which window talks to
		// the phone is the person's call — /telegram on, or opening a session while the bridge is free.
		beat(this.leaseFile, this.me, false);
	}

	/** Put the lease back, when we are the one holding it. */
	private giveBack(shutdown = true): void {
		if (!this.holdsBridge) return;
		this.holdsBridge = false;
		try {
			release(this.leaseFile, this.me, shutdown && !this.userTurnedOff);
		} catch (error) {
			this.dbg("lease release failed", error instanceof Error ? error.message : String(error));
		}
	}

	/** Who is alive, and which of them owns the connection — the answer /telegram who asks for. */
	bridgeRoster(): { holder: BridgeOwner | null; sessions: BridgeSession[]; mine: string } {
		const state = readState(this.leaseFile);
		const now = Date.now();
		return {
			holder: state.bridge && holderAlive(state.bridge) ? state.bridge : null,
			sessions: state.sessions.filter((session) => now - session.heartbeat < LEASE_TTL_MS),
			mine: this.me.owner,
		};
	}

	/** Plain shape of the roster for a chat card. */
	bridgeSessions(): { label: string; pid: number; connected: boolean; holding: boolean; here: boolean }[] {
		const roster = this.bridgeRoster();
		return roster.sessions.map((session) => ({
			label: session.owner === this.me.owner ? this.sessionLabel() || session.label || "pi" : session.label || "pi",
			pid: session.pid,
			// Our own line is answered live, not from the last heartbeat: a person who just typed
			// /telegram off should see "off" on their phone, not whatever was true 15 seconds ago.
			connected: session.owner === this.me.owner ? this.connectedNow : session.connected,
			holding: session.owner === this.me.owner ? this.holdsBridge : session.holding,
			here: session.owner === this.me.owner,
		}));
	}

	/**
	 * `/telegram off`: this window lets go and stays off until a person says otherwise. A session event
	 * must not quietly undo that choice; `on` or `start` is the way back.
	 */
	async turnOff(): Promise<void> {
		this.userTurnedOff = true;
		await this.stop("turned off in this session");
		this.startLeaseTick(); // still alive, still on the roster, still able to take over later
	}

	/** `/telegram stop`: pause the polling in this window without deciding anything for later. */
	async disconnect(): Promise<void> {
		this.userTurnedOff = false;
		await this.stop("stopped in this session");
		this.startLeaseTick(); // on the roster, and free to pick the bridge up again by itself
	}

	/** `/telegram start`: connect if the bridge is free. Never takes it off another live window. */
	async connect(): Promise<void> {
		// Typing `start` in this window is a person asking for the connection, so it ends an `off`.
		this.userTurnedOff = false;
		await this.start({ force: false });
	}

	/**
	 * `/telegram restart`: reconnect this window in place when it already holds the bridge. Another
	 * window holding it is not ours to restart, so we stand down and say who has it.
	 */
	async restartBridge(): Promise<{ ok: boolean; error?: string }> {
		this.userTurnedOff = false;
		this.stopLeaseTick();
		return this.start({ force: readState(this.leaseFile).bridge?.token === this.me.token });
	}

	/** Phone-side equivalent of `/telegram off`. */
	bridgeTurnOff(): Promise<void> {
		return this.turnOff();
	}

	/** `/telegram on`: take the bridge in this window, from whoever has it. */
	async takeOver(): Promise<void> {
		// Typing `on` is the way out of `off`; without this the window would never auto-reconnect again.
		this.userTurnedOff = false;
		this.stopLeaseTick();
		await this.start({ force: true });
	}

	private async runPollLoop(signal: AbortSignal): Promise<void> {
		let offset = this.cfg.offset ?? 0;
		let failures = 0;
		this.dbg("poll loop open at offset", offset);
		while (!signal.aborted) {
			try {
				const bot = this.bot;
				if (!bot) return;
				const updates = await bot.getUpdates(offset, 25);
				failures = 0;
				if (updates.length) this.dbg("poll batch", updates.length, "offset", offset);
				for (const update of updates) {
					if (signal.aborted) return;
					offset = Math.max(offset, update.update_id + 1);
					this.cfg.offset = offset;
					this.enqueueUpdate(update);
				}
				if (updates.length) saveConfig(this.cfg);
			} catch (error) {
				if (signal.aborted) return;
				failures += 1;
				if (error instanceof TelegramError && error.code === 409) {
					// Usually means another pi window started polling: hand the lease over instead of
					// warning forever. If the lease says this window still owns it, the other poller is
					// something outside pi, and one warning a minute is enough to notice it.
					const seen = beat(this.leaseFile, this.me, true);
					if (seen.mine || !seen.holder) {
						if (!seen.mine && !seen.holder) {
							// The window that took our lease is no longer running: take it back and keep polling.
							this.dbg("409: lease held by something that is gone, reclaiming", seen.gone ? seen.gone.owner : "an empty lease");
							claim(this.leaseFile, this.me, true);
							this.holdsBridge = true;
						}
						if (Date.now() - this.conflictWarnAt > 60_000) {
							this.conflictWarnAt = Date.now();
							this.notifyUi(
								this.eventCtx,
								pick(
									this.defaultLang(),
									"telegram: 409 충돌 — 같은 토큰을 쓰는 다른 프로그램(webhook 포함)이 이미 polling 중이에요. 다른 pi 세션이 아니라면 /telegram token 으로 토큰을 바꾸세요.",
									"telegram: 409 conflict — something outside pi already polls this token (another poller or a webhook). If it is not another pi window, rotate it with /telegram token <new>.",
								),
								"warning",
							);
						}
					} else {
						this.holdsBridge = false;
						this.notifyUi(
							this.eventCtx,
							pick(
								this.defaultLang(),
								"telegram: 409 충돌 — 다른 pi 창이 이 봇을 polling 중이에요 (그 창에서 /telegram on을 누른 경우) — 이 창은 연결을 끊어요 · 여기서 /telegram on으로 되찾기",
								"telegram: 409 conflict — another pi window is polling this bot (someone typed /telegram on there) — disconnecting this window · /telegram on here takes it back",
							),
							"warning",
						);
						await this.stop(undefined, true);
						this.startLeaseTick();
						return;
					}
					await sleep(5000);
					continue;
				}
				if (failures === 3) this.notifyUi(this.eventCtx, `telegram connection trouble: ${errorMessage(error)}`, "warning");
				await sleep(Math.min(20_000, 1000 * 2 ** Math.min(failures, 5)));
			}
		}
	}

	// --------------------------------------------------------------- inbound

	/** Serialize handling per chat; keep the poll loop free so one slow action cannot freeze everything. */
	private enqueueUpdate(update: TgUpdate): void {
		const chatId = update.callback_query?.message?.chat.id ?? update.message?.chat.id ?? update.edited_message?.chat.id ?? update.channel_post?.chat.id ?? 0;
		const key = String(chatId);
		const previous = this.chatQueues.get(key) ?? Promise.resolve();
		const task = previous
			.then(() => this.handleUpdate(update))
			.catch((error: unknown) => this.reportError(`update ${update.update_id}`, error))
			.finally(() => {
				this.inFlight.delete(task);
				if (this.chatQueues.get(key) === task) this.chatQueues.delete(key);
			});
		this.inFlight.add(task);
		this.chatQueues.set(key, task);
	}

	private async handleUpdate(update: TgUpdate): Promise<void> {
		const message = update.message ?? update.edited_message ?? update.channel_post;
		if (message) {
			await this.handleMessage(message, Boolean(update.edited_message));
			return;
		}
		if (update.callback_query) await this.handleCallbackQuery(update.callback_query);
	}

	/** Token bucket per chat: burst allowance refilled over time. True means "you may proceed". */
	private allowInbound(chatId: number, paired: boolean): boolean {
		const budget = paired ? PAIRED_BUDGET : UNPAIRED_BUDGET;
		const now = Date.now();
		const entry = this.inboundBudget.get(chatId) ?? { tokens: budget.capacity, at: now };
		entry.tokens = Math.min(budget.capacity, entry.tokens + ((now - entry.at) / 60_000) * budget.refillPerMin);
		entry.at = now;
		if (entry.tokens < 1) {
			this.inboundBudget.set(chatId, entry);
			return false;
		}
		entry.tokens -= 1;
		this.inboundBudget.set(chatId, entry);
		return true;
	}

	/**
	 * The switches in telegram.json are meant to be edited by hand, so an edit should not need a pi
	 * restart. Re-read them when a person does something — not on every poll, and never when the file
	 * is missing, which would erase the chats this window is serving.
	 */
	private refreshSwitches(): void {
		if (Date.now() - this.lastSwitchRead < 1_500) return;
		this.lastSwitchRead = Date.now();
		if (!existsSync(configPath())) return;
		// Switches only. Chats, offset and the queued notice belong to this window — taking them from
		// disk would undo work that has not been written yet.
		mergeSwitchesFrom(this.cfg, loadConfig());
	}

	/** Chat kind as Telegram last told us, falling back to what the pairing recorded. */
	private chatKind(chatId: number, message?: TgMessage): "private" | "group" | "supergroup" | "channel" {
		return message?.chat?.type ?? this.chatTypes.get(chatId) ?? this.cfg.chats.find((chat) => chat.chatId === chatId)?.type ?? "private";
	}

	/** Say something once in a while, not on every message: a refusal that repeats is a new flood. */
	private async noticeOnce(chatId: number, key: string, text: Localized, everyMs = 10 * 60_000): Promise<void> {
		const id = `${chatId}:${key}`;
		const last = this.lastNotice.get(id) ?? 0;
		if (Date.now() - last < everyMs) return;
		this.lastNotice.set(id, Date.now());
		await this.sendHtml(chatId, text).catch(() => undefined);
	}

	private rememberChat(message: TgMessage): string {
		const chatId = message.chat.id;
		if (message.chat.type) this.chatTypes.set(chatId, message.chat.type);
		const label = message.chat.title ?? [message.chat.first_name, message.chat.last_name].filter(Boolean).join(" ") ?? message.chat.username ?? `chat ${chatId}`;
		this.chatTitles.set(chatId, label);
		this.noteClientLanguage(chatId, message.from?.language_code);
		return label;
	}

	/**
	 * Telegram names the language of the user's client on every update. It is the only honest signal we
	 * have about how to sound to this person, so remember it — on the chat record when there is one, so
	 * a restart does not change the language half way through somebody's week.
	 */
	private noteClientLanguage(chatId: number, code: string | undefined): void {
		const lang = langFromTelegramCode(code);
		if (!lang) return;
		if (this.seenLang.get(chatId) !== lang) this.seenLang.set(chatId, lang);
		const record = this.cfg.chats.find((chat) => chat.chatId === chatId);
		if (record && record.tgLang !== lang) {
			record.tgLang = lang;
			this.save();
		}
	}

	private async handleMessage(message: TgMessage, edited: boolean): Promise<void> {
		this.refreshSwitches();
		const chatId = message.chat.id;
		const label = this.rememberChat(message);
		const text = (message.text ?? message.caption ?? "").trim();

		// A group is not a private line. Anyone in the room sees the pairing code, and pairing the room
		// would hand pi, /bash and this machine to every member — so groups are refused unless the
		// operator turned allowGroups on, and even then only the one account that paired it may speak.
		const kind = this.chatKind(chatId, message);
		if (kind !== "private") {
			if (!this.cfg.allowGroups) {
				await this.noticeOnce(chatId, "groups-closed", (lang) =>
					`🔒 <b>${pick(lang, "그룹 채팅은 받지 않아요", "group chats are not accepted")}</b>\n${pick(lang, "이 브리지는 운영자와의 1:1 대화만 사용합니다. 그룹을 열려면 pi에서 <code>telegram.json</code>의 <code>allowGroups</code>를 켜세요.", "this bridge answers the operator's private chat only. To open groups, set <code>allowGroups</code> in <code>telegram.json</code> in pi.")}`,
				);
				this.notifyUi(this.eventCtx, `telegram: a ${kind} chat (${chatId}) tried to use the bridge while groups are closed`, "info");
				return;
			}
			const record = this.cfg.chats.find((chat) => chat.chatId === chatId);
			if (record?.ownerUserId !== undefined && message.from?.id !== undefined && message.from.id !== record.ownerUserId) {
				await this.noticeOnce(chatId, "group-guest", (lang) => pick(lang, "ℹ️ 이 그룹에서는 브리지를 붙인 사람만 pi에 말할 수 있어요.", "ℹ️ only the account that paired this bridge may speak to pi in this group."));
				return;
			}
		}

		if (!this.isPaired(chatId)) {
			// Strangers get a strict budget and no reply once it runs out: an unanswered bot does not
			// burn the quota that the operator's mirrored answers need.
			if (!this.allowInbound(chatId, false)) {
				this.dbg("unpaired flood dropped", chatId);
				return;
			}
			await this.handleUnpairedChat(chatId, label, text, message);
			return;
		}
		if (!this.allowInbound(chatId, true)) {
			const budget = this.inboundBudget.get(chatId);
			if (!budget?.warnedAt || Date.now() - budget.warnedAt > 60_000) {
				if (budget) budget.warnedAt = Date.now();
				await this.sendHtml(chatId, (lang) => `⏳ <i>${pick(lang, "너무 빨라요 — 잠시 후 다시 보내 주세요", "too fast — send it again in a moment")} (${pick(lang, "1분당 약", "about")} ${PAIRED_BUDGET.refillPerMin}${pick(lang, "개 처리", "/min")}).</i>`);
			}
			return;
		}
		if (text.length > MAX_INBOUND_TEXT) {
			await this.sendHtml(
				chatId,
				(lang) =>
					`⚠️ <i>${pick(lang, "지나치게 긴 메시지예요", "that message is far too long")} (${text.length} ${pick(lang, "자, 최대", "chars, max")} ${MAX_INBOUND_TEXT}). ${pick(lang, "파일로 보내 주시면 전체를 읽을 수 있어요 — 예: /bash 로 읽히기.", "send it as a file and all of it can be read — e.g. read it with /bash.")}</i>`,
			);
			return;
		}
		if (edited) {
			await this.sendHtml(chatId, L("ℹ️ 편집된 메시지는 무시했어요. 처음부터 다시 보내 주세요.", "ℹ️ edited messages are ignored — send it again from scratch."));
			return;
		}
		if (!message.from && message.chat.type !== "channel") return;

		const match = COMMAND_RE.exec(text);
		if (match) {
			const command = match[1].toLowerCase();
			const args = (match[2] ?? "").trim();
			this.dbg("command", `/${command}`, "chat:", chatId, "args:", args.slice(0, 40));
			try {
				await this.commands.handle({ chatId, userId: message.from?.id ?? chatId, command, args, raw: text });
			} catch (error) {
				await this.sendHtml(chatId, (lang) => `⚠️ /${escapeHtml(command)} ${pick(lang, "실패", "failed")}: ${escapeHtml(errorMessage(error))}`);
			}
			return;
		}
		// A chat sitting in ✏️ mode is answering somebody else's questionnaire, not prompting pi.
		if (await this.questions.consumeText(chatId, text)) {
			this.dbg("typed answer captured", chatId);
			return;
		}
		await this.deliverToPi(chatId, message, text);
	}

	private async handleUnpairedChat(chatId: number, label: string, text: string, message: TgMessage): Promise<void> {
		const entry = this.pending.get(chatId);
		const codeMatch = CODE_RE.exec(text);
		if (entry && entry.cooldownUntil && Date.now() < entry.cooldownUntil) {
			const wait = Math.ceil((entry.cooldownUntil - Date.now()) / 1000);
			await this.sendHtml(chatId, (lang) => `⏳ <i>${pick(lang, `코드를 ${PAIR_MAX_ATTEMPTS}번 틀려서 일시 정지`, `${PAIR_MAX_ATTEMPTS} wrong codes — this chat is cooling down`)} — ${pick(lang, `${wait}초 후 새 코드로 다시 시도하세요.`, `try the new code again in ${wait}s.`)} ${pick(lang, "운영자에게 알렸어요.", "the operator has been told.")}</i>`);
			return;
		}
		if (entry && codeMatch && entry.code === codeMatch[1]) {
			// The code belongs to the person who asked, not to the chat. In a room that is the difference
			// between pairing the operator and pairing whoever saw the code first.
			if (entry.userId !== undefined && message.from?.id !== undefined && message.from.id !== entry.userId) {
				await this.sendHtml(chatId, L("⛔ <i>코드를 요청한 텔레그램 계정이 직접 입력해야 해요. pi에서 <code>/telegram-pair</code>로 승인할 수도 있어요.</i>", "⛔ <i>the Telegram account that asked for the code has to type it. The operator can also approve with <code>/telegram-pair</code> in pi.</i>"));
				this.notifyUi(this.eventCtx, `telegram: pairing code for ${label} (${chatId}) typed by a different account — not paired`, "warning");
				return;
			}
			this.approvePending(entry);
			await this.sendHtml(chatId, L("✅ paired! 텍스트는 pi 프롬프트로 바로 전달됩니다.\n/help 로 명령어를 볼 수 있어요.", "✅ paired! Your text goes straight to pi now.\n/help lists the commands."));
			this.notifyUi(this.eventCtx, `telegram paired: ${label} (${chatId})`, "info");
			return;
		}
		if (entry && codeMatch) {
			// A wrong code is someone trying to get in. Rotate, cool down, and tell the operator.
			entry.attempts = (entry.attempts ?? 0) + 1;
			if (entry.attempts >= PAIR_MAX_ATTEMPTS) {
				entry.cooldownUntil = Date.now() + PAIR_COOLDOWN_MS;
				entry.code = randomCode();
				entry.attempts = 0;
				this.notifyUi(this.eventCtx, 
					`telegram: ${label} (${chatId}) guessed pairing codes ${PAIR_MAX_ATTEMPTS} times — code rotated, chat on cooldown for ${PAIR_COOLDOWN_MS / 60_000} minutes`,
					"warning",
				);
				await this.sendHtml(chatId, L(`⛔ <i>코드를 여러 번 틀렸어요. 코드가 바뀌었고 잠시 후 다시 시도할 수 있어요.</i>`, `⛔ <i>too many wrong codes. The code has changed, and you can try again shortly.</i>`));
				return;
			}
			await this.sendHtml(chatId, (lang) => `⛔ <i>${pick(lang, "그 코드가 아니에요", "that is not the code")} (${entry.attempts}/${PAIR_MAX_ATTEMPTS}). ${pick(lang, "운영자에게 코드를 다시 물어보세요.", "ask the operator for the code again.")}</i>`);
			return;
		}
		const fresh: PendingChat = entry ?? { chatId, code: randomCode(), label, createdAt: Date.now(), userId: message.from?.id };
		fresh.label = label;
		this.pending.set(chatId, fresh);
		this.prunePending();
		await this.sendHtml(
			chatId,
			(lang) =>
				`🔒 <b>${pick(lang, "pairing 필요", "pairing required")}</b>\n${pick(lang, "pi 운영자가 pi 터미널에서 확인해야 합니다:", "the pi operator has to confirm this in the pi terminal:")}\n1. <code>/telegram-pair</code> → ${pick(lang, "대기 목록과 코드 확인", "see the pending list and the code")}\n2. ${pick(lang, "pi에서", "in pi")} <code>/telegram-pair &lt;code&gt;</code>\n\n${pick(lang, `또는 운영자가 보내준 ${PAIR_CODE_RANGE[0].toString().length}자리 코드를 여기에 입력하면 허용됩니다.`, `or type the ${PAIR_CODE_RANGE[0].toString().length}-digit code the operator sends you here.`)}`,
		);
		this.notifyUi(this.eventCtx, `telegram pairing request: ${label} (${chatId}) → code ${fresh.code} (approve with /telegram-pair ${fresh.code})`, "info");
	}

	private approvePending(entry: PendingChat): void {
		this.pending.delete(entry.chatId);
		this.addChat(entry.chatId, entry.label, this.chatKind(entry.chatId), entry.userId);
	}

	private addChat(chatId: number, label: string, type?: "private" | "group" | "supergroup" | "channel", ownerUserId?: number): void {
		if (this.cfg.chats.some((chat) => chat.chatId === chatId)) return;
		const record: TelegramChatRecord = { chatId, label, addedAt: Date.now(), tgLang: this.seenLang.get(chatId), type, ownerUserId };
		this.cfg.chats.push(record);
		writeConfigNow(this.cfg);
	}

	private prunePending(): void {
		const now = Date.now();
		for (const [chatId, entry] of this.pending) if (now - entry.createdAt > PAIRING_TTL_MS) this.pending.delete(chatId);
	}

	private async deliverToPi(chatId: number, message: TgMessage, text: string): Promise<void> {
		const { images, texts } = await this.collectAttachments(chatId, message);
		const quoted = message.reply_to_message
			? `[replying to: ${truncate((message.reply_to_message.text ?? message.reply_to_message.caption ?? "(non-text message)").replace(/\s+/g, " "), 400)}]\n`
			: "";
		const body = [quoted + text.trim(), ...texts].filter((part) => part.trim()).join("\n\n").trim();
		if (!body && !images.length) {
			await this.sendHtml(
				chatId,
				L(
					"ℹ️ 텍스트나 이미지를 보내 주세요 — 코드·텍스트 파일도 첨부로 열어요.\n· PDF·엑셀 같은 파일은 컴퓨터에 저장한 뒤 경로를 말해 주세요 · 명령어 목록은 /help",
					"ℹ️ send text or an image — code and text files come through as attachments.\n· for PDFs, spreadsheets and the like, keep the file on the machine and tell me its path · /help lists the commands",
				),
			);
			return;
		}
		if (body) this.noteTelegramInput(body);
		const content: string | (TextPart | ImagePart)[] = images.length
			? [{ type: "text", text: body || "(see attached)" }, ...images]
			: body;
		if (this.contextBusy) {
			this.heldPrompts.push({ chatId, text: body, content });
			await this.sendHtml(
				chatId,
				(lang) =>
					`⏳ <i>${pick(lang, "지금 컨텍스트를 압축/요약 중이에요. 이 메시지는 그다음에 pi에 전달될 거예요", "pi is compacting its context right now — this message reaches pi afterwards")} (${pick(lang, "대기", "queued")} ${this.heldPrompts.length}).</i>`,
			);
			this.dbg("prompt held for compaction", chatId, body.slice(0, 40));
			return;
		}
		try {
			this.pi.sendUserMessage(content, this.isIdle() ? undefined : { deliverAs: "steer" });
			this.watchPrompt(chatId);
			// Fire and forget: the typing hint is throttled on its own lane and must never delay the
			// rest of this chat's queue (the mirror keeps it alive while pi runs).
			void this.bot?.sendChatAction(chatId, "typing");
		} catch (error) {
			await this.sendHtml(chatId, (lang) => `⚠️ ${pick(lang, "pi에 보내지 못했어요", "pi could not receive it")}: ${escapeHtml(redactSecrets(errorMessage(error)))}`);
		}
	}

	/** Used by our own session-control paths (tree navigation can generate branch summaries). */
	setContextBusy(busy: boolean, reason: string): void {
		if (this.contextBusy === busy) return;
		this.contextBusy = busy;
		this.dbg("context busy", busy, reason);
		if (!busy) void this.releaseHeldPrompts(reason).catch((error) => this.reportError("held prompts", error));
	}

	/** pi blocks prompts while it compacts, so the chat is told what it is waiting for. */
	private async announceCompaction(reason: CompactionReason, willRetry: boolean): Promise<void> {
		const usage = this.eventCtx?.getContextUsage();
		// One fact per line. These notices used to stack the trigger and a follow-up clause on one
		// line, which on a phone read as a sentence with another sentence glued to its end.
		const lines: Localized = (lang) => {
			const out = [`🗜 <i>${pick(lang, "컨텍스트 압축 중…", "compacting the context…")}</i>`];
			if (usage?.tokens != null) out.push(`· ${formatCount(usage.tokens)} tokens${usage.percent != null ? ` (${Math.round(usage.percent)}%)` : ""}`);
			out.push(`· ${compactionReasonLabel(reason, lang)}`);
			if (willRetry) out.push(`· ${pick(lang, "압축이 끝나면 지금 턴을 다시 시도해요.", "this turn starts over once the summary is in.")}`);
			if (this.heldPrompts.length) out.push(`· ${pick(lang, `이미 보낸 메시지 ${this.heldPrompts.length}개는 압축이 끝나면 자동으로 전달돼요.`, `the ${this.heldPrompts.length} message(s) you already sent go through on their own.`)}`);
			return out.join("\n");
		};
		await this.broadcast(lines, { markdown: false });
	}

	private async announceCompactionDone(entry: { tokensBefore?: number } | undefined, reason: CompactionReason): Promise<void> {
		const elapsed = this.compactingAt ? ((Date.now() - this.compactingAt) / 1000).toFixed(1) : undefined;
		this.compactingAt = 0;
		const before = typeof entry?.tokensBefore === "number" ? formatCount(entry.tokensBefore) : undefined;
		const after = this.eventCtx?.getContextUsage()?.tokens;
		const lines: Localized = (lang) => {
			const out = [`✅ <i>${pick(lang, "컨텍스트 압축 완료", "context compacted")}</i>`];
			if (before) out.push(`· ${before} → ${after != null ? formatCount(after) : pick(lang, "요약", "summary")}`);
			if (elapsed) out.push(`· ${elapsed}${pick(lang, "초 걸림", "s")}`);
			out.push(`· ${compactionReasonLabel(reason, lang)}`);
			return out.join("\n");
		};
		await this.broadcast(lines, { markdown: false });
	}

	private async announceCompactionFailed(event: { aborted: boolean; errorMessage?: string; reason: CompactionReason }): Promise<void> {
		this.compactingAt = 0;
		const detail = cleanCompactionError(event.errorMessage);
		const lines: Localized = (lang) => {
			const out = [`⚠️ <i>${pick(lang, "컨텍스트 압축", "compaction")} ${event.aborted ? pick(lang, "중단", "stopped") : pick(lang, "실패", "failed")}</i>`, `· ${compactionReasonLabel(event.reason, lang)}`];
			if (detail) out.push(`· ${pick(lang, "오류", "error")}: ${escapeHtml(truncate(redactSecrets(detail), 300))}`);
			return out.join("\n");
		};
		await this.broadcast(lines, { markdown: false });
	}

	private releaseContextBusy(reason: string): void {
		this.contextBusy = false;
		this.dbg("context free", reason, "held:", this.heldPrompts.length);
		void this.releaseHeldPrompts(reason).catch((error) => this.reportError("held prompts", error));
	}

	/** Deliver everything Telegram parked while pi was busy rebuilding its context. */
	private async releaseHeldPrompts(reason: string): Promise<void> {
		if (!this.heldPrompts.length) return;
		const held = this.heldPrompts;
		this.heldPrompts = [];
		for (const entry of held) {
			try {
				this.pi.sendUserMessage(entry.content, this.isIdle() ? undefined : { deliverAs: "followUp" });
				this.watchPrompt(entry.chatId);
				void this.bot?.sendChatAction(entry.chatId, "typing");
			} catch (error) {
				this.reportError("held prompt", error);
				await this.sendHtml(entry.chatId, (lang) => `⚠️ ${pick(lang, "압축 뒤에 보내려던 메시지를 전달하지 못했어요", "the message parked behind the compaction could not be delivered")}: ${escapeHtml(redactSecrets(errorMessage(error)))}`).catch(() => undefined);
			}
		}
		this.dbg("held prompts released", reason, held.length);
		const perChat = new Map<number, number>();
		for (const entry of held) perChat.set(entry.chatId, (perChat.get(entry.chatId) ?? 0) + 1);
		for (const [chat, count] of perChat)
			await this.sendHtml(chat, (lang) => `✅ <i>${pick(lang, `압축 끝 — 기다리던 메시지 ${count}개를 pi에 보냈어요.`, `compaction over — the ${count} waiting message(s) went to pi.`)}</i>`).catch(() => undefined);
	}

	private watchPrompt(chatId: number): void {
		this.clearPromptWatch();
		this.lastPromptAt = Date.now();
		const timer = setTimeout(() => void this.promptStall(chatId).catch(() => undefined), PROMPT_WATCHDOG_MS);
		timer.unref?.();
		this.promptWatch = { chatId, startedAt: Date.now(), timer };
		this.dbg("prompt watch armed", chatId);
	}

	private clearPromptWatch(reason?: string): void {
		const watch = this.promptWatch;
		if (!watch) return;
		clearTimeout(watch.timer);
		this.promptWatch = undefined;
		if (reason === "run started" && this.lastPromptAt) {
			// How long pi took to actually start the run — the number users feel as "천천히 답 온다".
			this.turnDelays.push(Date.now() - this.lastPromptAt);
			if (this.turnDelays.length > 6) this.turnDelays.shift();
		}
		if (reason) this.dbg("prompt watch:", reason);
	}

	/** No run ever started for a delivered prompt: say why instead of leaving the chat hanging. */
	private async promptStall(chatId: number): Promise<void> {
		this.promptWatch = undefined;
		this.dbg("prompt watchdog check", chatId, "bot:", Boolean(this.bot), "idle:", this.eventCtx ? this.eventCtx.isIdle() : "no ctx");
		if (!this.bot) return; // bridge already stopped; the replacement instance owns the chat now
		const ctx = this.eventCtx;
		if (ctx && !ctx.isIdle()) return; // a run is in flight, it was just slow to announce
		const model = this.currentModelKey();
		const why: Localized = !ctx
			? L("브리지에 pi 세션 정보가 없어요. /tg restart 후 다시 시도하세요.", "the bridge has no pi session — try /tg restart and send it again.")
			: !ctx.model
				? L("선택된 모델이 없어요 — pi 터미널에서 /model 또는 /login 으로 provider를 연결하세요.", "no model is selected — connect a provider with /model or /login in the pi terminal.")
				: L("pi가 실행을 시작하지 않았어요 — provider 인증이나 모델 설정을 확인하세요 (pi 터미널에 오류가 찍혔을 수 있어요).", "pi never started the run — check the provider credentials and the model (an error was probably printed in the pi terminal).");
		this.dbg("prompt watchdog fired", chatId, "model:", model ?? "none");
		await this.sendHtml(
			chatId,
			(lang) =>
				`⚠️ <b>${pick(lang, "프롬프트가 pi에서 실행되지 않았어요", "pi never ran that prompt")}</b>\n${pick(lang, "모델", "model")} <code>${escapeHtml(model ?? pick(lang, "없음", "none"))}</code> · ${escapeHtml(why(lang))}\n${pick(lang, "/status 로 상태를 확인하세요.", "check /status for details.")}${this.lastError ? `\n${pick(lang, "마지막 브리지 오류", "last bridge error")}: ${escapeHtml(redactSecrets(truncate(this.lastError, 200)))}` : ""}`,
		).catch(() => undefined);
	}

	private async collectAttachments(chatId: number, message: TgMessage): Promise<{ images: ImagePart[]; texts: string[] }> {
		if (!this.bot) return { images: [], texts: [] };
		this.dbg("attachments", chatId, "photo:", message.photo?.length ?? 0, "doc:", message.document?.file_name ?? "-", "voice:", message.voice ? 1 : 0);
		const images: ImagePart[] = [];
		const texts: string[] = [];
		const notes: Localized[] = [];
		const photo = message.photo?.length ? message.photo[message.photo.length - 1] : undefined;
		if (photo) {
			try {
				images.push(await this.downloadImage(photo.file_id));
			} catch (error) {
				notes.push((lang) => `${pick(lang, "이미지 다운로드 실패", "image download failed")}: ${errorMessage(error)}`);
			}
		}
		const document = message.document;
		const oversized = Boolean(document?.file_size && document.file_size > MAX_ATTACHMENT_BYTES);
		if (oversized && document?.file_size) {
			notes.push((lang) => `${pick(lang, "파일이 너무 커요", "that file is too large")} (${formatBytes(document?.file_size ?? 0)}, ${pick(lang, "최대", "max")} ${formatBytes(MAX_ATTACHMENT_BYTES)}) — ${pick(lang, "더 작은 조각으로 보내 주세요", "send it in smaller pieces")}`);
		}
		if (document && !oversized) {
			const mime = document.mime_type ?? "";
			this.dbg("attachment document", document.file_name ?? "?", mime || "(no mime)");
			if (mime.startsWith("image/")) {
				try {
					images.push(await this.downloadImage(document.file_id));
				} catch (error) {
					notes.push((lang) => `${pick(lang, "이미지 다운로드 실패", "image download failed")}: ${errorMessage(error)}`);
				}
			} else if (isTextLike(document.file_name, mime)) {
				try {
					const raw = await this.download(document.file_id);
					this.dbg("document inlined", document.file_name, raw.byteLength, "bytes");
					const name = safeFileName(document.file_name ?? "attachment");
					const body = Buffer.from(raw).toString("utf8");
					// Hand the body back rather than sending it: a caption plus an attachment is one thing
					// the person said, and pi should hear it as one prompt, not two turns.
					texts.push(`Attached file from Telegram: ${name}\n\n\`\`\`\n${truncate(body, 24_000)}\n\`\`\``);
				} catch (error) {
					notes.push((lang) => `${pick(lang, "파일 읽기 실패", "file read failed")}: ${errorMessage(error)}`);
				}
			} else {
				notes.push(
					(lang) =>
						`${pick(lang, "첨부한 파일을 읽을 수 없어요", "unsupported attachment")}: ${safeFileName(document.file_name ?? "")} (${formatBytes(document.file_size ?? 0)}) — ${pick(lang, "pi가 바로 읽지 못해요. 파일은 컴퓨터에 있으니 경로를 알려주세요", "pi cannot read it directly — the file lives on the machine, so send me its path")}`,
				);
			}
		}
		if (message.audio || message.voice) notes.push((lang) => pick(lang, "음성 메시지는 텍스트로 바뀌지 않아요 — 글로 보내 주세요", "voice messages are not transcribed — send text"));
		if (message.video || message.animation || message.video_note) notes.push((lang) => pick(lang, "동영상은 pi로 넘기지 않아요", "video is not forwarded to pi"));
		if (message.sticker) notes.push((lang) => `${pick(lang, "스티커", "sticker")} ${message.sticker?.emoji ?? ""}`.trim());
		if (notes.length) await this.sendHtml(chatId, (lang) => `ℹ️ ${escapeHtml(notes.map((note) => (typeof note === "string" ? note : note(lang))).join(" · "))}`).catch(() => undefined);
		return { images, texts };
	}

	private async download(fileId: string): Promise<Uint8Array> {
		const file = await this.bot?.getFile(fileId);
		if (!file?.file_path) throw new TelegramError("getFile", 404, "telegram did not return a file path");
		return this.bot!.downloadFile(file.file_path);
	}

	private async downloadImage(fileId: string): Promise<ImagePart> {
		const file = await this.bot?.getFile(fileId);
		if (!file?.file_path) throw new TelegramError("getFile", 404, "telegram did not return a file path");
		const data = await this.bot!.downloadFile(file.file_path);
		const mimeType = /\.png$/i.test(file.file_path) ? "image/png" : /\.gif$/i.test(file.file_path) ? "image/gif" : /\.webp$/i.test(file.file_path) ? "image/webp" : "image/jpeg";
		return { type: "image", data: Buffer.from(data).toString("base64"), mimeType };
	}

	private async handleCallbackQuery(query: TgCallbackQuery): Promise<void> {
		const data = query.data ?? "";
		const chatId = query.message?.chat.id ?? 0;
		this.noteClientLanguage(chatId, query.from?.language_code);
		if (!data.startsWith(CALLBACK_PREFIX)) {
			await this.bot?.answerCallbackQuery(query.id);
			return;
		}
		if (!this.isPaired(chatId)) {
			await this.bot?.answerCallbackQuery(query.id, pick(this.lang(chatId), "이 채팅은 아직 pairing 되지 않았어요", "this chat is not paired yet"), true);
			return;
		}
		const token = data.slice(CALLBACK_PREFIX.length);
		const entry = this.tokens.get(token);
		this.dbg("callback", data, "known:", Boolean(entry), "action:", entry?.action.kind);
		if (!entry) {
			await this.bot?.answerCallbackQuery(query.id, pick(this.lang(chatId), "이 버튼은 만료됐어요 — /help 로 다시 여세요", "that button has expired — open /help again"), true);
			if (query.message && chatId) await this.bot?.clearKeyboard(chatId, query.message.message_id);
			return;
		}
		if (entry.chatId !== chatId) {
			// A button is for the chat it was rendered into. Without this, any paired chat (or any member
			// of a paired group) could replay another chat's keyboard — switch models, resume a foreign
			// session, unpair a chat.
			await this.bot?.answerCallbackQuery(query.id, pick(this.lang(chatId), "이 버튼은 다른 채팅에서 열린 거예요", "that button belongs to a different chat"), true);
			this.dbg("callback token from the wrong chat", chatId, "->", entry.chatId);
			this.notifyUi(this.eventCtx, `telegram: ignored a keyboard tap from chat ${chatId} — that button belongs to ${entry.chatId}`, "warning");
			return;
		}
		if (entry.action.kind === "ask:answer") {
			const value = entry.action.value ?? "";
			entry.answer?.resolve(value);
			await this.bot?.answerCallbackQuery(query.id, value);
			return;
		}
		try {
			if (entry.action.kind.startsWith("askq:")) {
				// A questionnaire another extension asked: whoever taps first answers it, and the
				// keyboards in the other chats close once one answer landed.
				const result = await this.questions.handleCallback(chatId, query.message?.message_id, entry);
				await this.bot?.answerCallbackQuery(query.id, result.toast || undefined, result.showAlert);
				if (result.keep) this.keepToken(token);
				else this.dropToken(token);
				return;
			}
			const result = await this.commands.handleCallback(chatId, query.message?.message_id, entry);
			await this.bot?.answerCallbackQuery(query.id, result.toast || undefined, result.showAlert);
			if (result.keep) this.keepToken(token);
			else this.dropToken(token);
		} catch (error) {
			await this.bot?.answerCallbackQuery(query.id, pick(this.lang(chatId), "실패", "failed"), true);
			this.notifyUi(this.eventCtx, `telegram callback failed: ${errorMessage(error)}`, "warning");
		}
	}

	// ------------------------------------------------------------- Hub: out

	async send(chatId: number, text: Localized, options: SendOptions = {}): Promise<number | undefined> {
		if (!this.bot) throw new Error("telegram bridge is not running");
		// Rendered per chat: the same notice can go out in Korean here and English there.
		let body = render(text, this.lang(chatId));
		// Exact known secrets (our own bot token above all) never ride along, whoever authored the text.
		if (this.cfg.redactTranscript) body = redactSecrets(body);
		body = scrubKnownSecrets(body);
		const markup = options.keyboard?.length ? { inline_keyboard: options.keyboard } : undefined;
		const base = {
			...(markup ? { reply_markup: markup } : {}),
			...(options.replyToMessageId ? { reply_to_message_id: options.replyToMessageId } : {}),
			...(options.silent ? { disable_notification: true } : {}),
		};
		let firstId: number | undefined;
		if (options.markdown === false) {
			for (const piece of splitHtmlChunks(body, 4000)) {
				const sent = await this.bot.sendSafe(chatId, piece, base);
				firstId ??= sent?.message_id;
			}
			return firstId;
		}
		for (const chunk of toHtmlChunks(body)) {
			const sent = await this.bot.sendSafe(chatId, chunk, base);
			firstId ??= sent?.message_id;
		}
		return firstId;
	}

	/** Send text that already contains Telegram HTML. */
	async sendHtml(chatId: number, html: Localized, options: SendOptions = {}): Promise<void> {
		await this.send(chatId, html, { ...options, markdown: false });
	}

	async broadcast(text: Localized, options: SendOptions = {}): Promise<void> {
		for (const chatId of this.chats()) {
			try {
				await this.send(chatId, text, options);
			} catch {
				/* one unreachable chat must not stop the mirror */
			}
		}
	}

	async sendFile(chatId: number, data: Uint8Array, fileName: string, caption?: Localized): Promise<void> {
		if (!this.bot) throw new Error("telegram bridge is not running");
		// A file leaves this machine for Telegram's servers and the phone: scrub our own credentials.
		const shown = caption === undefined ? undefined : scrubKnownSecrets(render(caption, this.lang(chatId)));
		if (/\.(png|jpe?g|gif|webp)$/i.test(fileName)) await this.bot.sendPhoto(chatId, data, fileName, shown);
		else await this.bot.sendDocument(chatId, data, fileName, shown);
	}

	async broadcastFile(data: Uint8Array, fileName: string, caption?: string): Promise<void> {
		for (const chatId of this.chats()) {
			try {
				await this.sendFile(chatId, data, fileName, caption);
			} catch {
				/* ignore one failing chat */
			}
		}
	}

	async editKeyboard(chatId: number, messageId: number, text: string, rows: TgInlineKeyboardButton[][]): Promise<boolean> {
		if (!this.bot) return false;
		return this.bot.editSafe(chatId, messageId, text, { reply_markup: { inline_keyboard: rows } });
	}

	async clearKeyboard(chatId: number, messageId: number): Promise<void> {
		if (!this.bot) return;
		await this.bot.clearKeyboard(chatId, messageId);
	}

	notify(text: string, level: "info" | "warning" = "info"): void {
		this.notifyUi(this.eventCtx, text, level);
	}

	observeGoal(result: unknown): Localized | undefined {
		return this.goalView.observeToolResult(result);
	}

	goalState(): { goal?: GoalSnapshot; focus?: FocusState } {
		const goal = this.goalView.current();
		const focus = this.goalView.focusState();
		return { ...(goal ? { goal } : {}), ...(focus ? { focus } : {}) };
	}

	// -------------------------------------------------------------- Hub: pi

	piContext(): ExtensionContext {
		const ctx = this.eventCtx;
		if (!ctx) throw new Error("pi 세션 컨텍스트가 아직 없어요 — 확장이 로드된 pi에서 시도하세요");
		return ctx;
	}

	tryPiContext(): ExtensionContext | undefined {
		return this.eventCtx;
	}

	async withCommandContext(run: (ctx: ExtensionCommandContext) => Promise<void>): Promise<void> {
		const id = `x${++this.actionSeq}`;
		this.pendingActions.set(id, run);
		// The settler must exist before the marker is sent: pi can execute the /tgexec command
		// synchronously inside sendUserMessage, and then resolve() would be called on nothing.
		let settle!: () => void;
		let fail!: (error: Error) => void;
		const settled = new Promise<void>((resolve, reject) => {
			settle = resolve;
			fail = reject;
		});
		this.actionSettlers.set(id, { resolve: settle, reject: fail });
		this.pi.sendUserMessage(`/tgexec ${id}`, { expandPromptTemplates: true });
		const timer = setTimeout(() => {
			if (this.actionSettlers.delete(id)) {
				this.pendingActions.delete(id);
				this.dbg("command context timed out", id);
				fail(new Error("pi가 20초 안에 명령 컨텍스트를 주지 않았어요. pi 터미널에서 확장 명령이 동작하는지, pi가 대화 상자를 띄운 채 기다리고 있지 않은지 확인하세요."));
			}
		}, 20_000);
		timer.unref?.();
		try {
			await settled;
		} finally {
			clearTimeout(timer);
			this.pendingActions.delete(id);
			this.actionSettlers.delete(id);
		}
		this.dbg("withCommandContext resolved", id);
	}

	sendToPi(text: string, options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean }): void {
		this.pi.sendUserMessage(text, options);
	}

	isIdle(): boolean {
		const ctx = this.eventCtx;
		return ctx ? ctx.isIdle() : true;
	}

	abortRun(): void {
		this.eventCtx?.abort();
	}

	compactRun(instructions?: string): { ok: boolean; error?: Localized } {
		const ctx = this.tryPiContext();
		if (!ctx) return { ok: false, error: L("pi에 활성 세션이 없어요", "pi has no live session") };
		if (!ctx.isIdle()) return { ok: false, error: L("실행 중에는 압축할 수 없어요 (/abort 먼저)", "pi is running — /abort first") };
		try {
			ctx.compact(instructions ? { customInstructions: instructions } : undefined);
			return { ok: true };
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	setSessionName(name: string): void {
		this.pi.setSessionName(name);
	}

	sessionName(): string | undefined {
		return this.pi.getSessionName();
	}

	currentModelKey(): string | undefined {
		const model = this.eventCtx?.model;
		return model ? `${model.provider}/${model.id}` : undefined;
	}

	modelId(): string | undefined {
		return this.eventCtx?.model?.id;
	}

	listModels(query?: string): ModelLike[] {
		const ctx = this.tryPiContext();
		if (!ctx) return [];
		const registry: ModelRegistryLike = ctx.modelRegistry;
		const current = this.currentModelKey();
		const needle = query?.trim().toLowerCase();
		const seen = new Set<string>();
		const picked: RegistryModel[] = [];
		const push = (model: RegistryModel | undefined): void => {
			if (!isUsableModel(model)) return;
			const key = `${model.provider}/${model.id}`;
			if (seen.has(key)) return;
			seen.add(key);
			picked.push(model);
		};
		for (const model of registry.getAvailable()) push(model);
		// pi only calls a model "available" when its provider has credentials it recognises, so a
		// llama.cpp / ollama / lmstudio server on localhost vanishes from that list. Pull those back
		// in from the full registry — a local endpoint needs no provider key at all.
		for (const model of registry.getAll()) {
			if (seen.has(`${model?.provider}/${model?.id}`)) continue;
			if (isUsableModel(model) && modelIsLocal(registry, model)) push(model);
		}
		return picked
			.filter((model) => !needle || `${model.provider}/${model.id} ${model.name ?? ""}`.toLowerCase().includes(needle))
			.sort((a, b) => {
				const aKey = `${a.provider}/${a.id}`;
				const bKey = `${b.provider}/${b.id}`;
				if (aKey === current) return -1;
				if (bKey === current) return 1;
				// a machine's own models are the ones being reached for, so they come first
				const aLocal = modelIsLocal(registry, a);
				const bLocal = modelIsLocal(registry, b);
				if (aLocal !== bLocal) return aLocal ? -1 : 1;
				return aKey.localeCompare(bKey);
			})
			.map((model) => toModelLike(registry, model, current));
	}

	/** Every usable chat model pi knows about, available or not — the pool a typed reference searches. */
	private allChatModels(registry: ModelRegistryLike): RegistryModel[] {
		const out: RegistryModel[] = [];
		const seen = new Set<string>();
		for (const model of [...registry.getAvailable(), ...registry.getAll()]) {
			if (!isUsableModel(model)) continue;
			const key = `${model.provider}/${model.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(model);
		}
		return out;
	}

	searchModels(text: string, limit: number): ModelLike[] {
		const ctx = this.tryPiContext();
		if (!ctx) return [];
		const registry: ModelRegistryLike = ctx.modelRegistry;
		const current = this.currentModelKey();
		const needle = text.trim().toLowerCase();
		if (!needle) return this.listModels();
		const scored: { model: RegistryModel; score: number }[] = [];
		for (const model of this.allChatModels(registry)) {
			const key = `${model.provider}/${model.id}`.toLowerCase();
			const bareId = model.id.toLowerCase();
			const name = String(model.name ?? "").toLowerCase();
			// provider names never contain "/"; model ids sometimes do (openrouter, cloudflare)
			const afterProvider = key.slice(key.indexOf("/") + 1);
			let score = -1;
			if (key === needle || bareId === needle) score = 0;
			else if (afterProvider === needle) score = 1;
			else if (bareId.startsWith(needle) || afterProvider.startsWith(needle)) score = 2;
			else if (key.includes(needle)) score = 3;
			else if (name.includes(needle)) score = 4;
			if (score < 0) continue;
			scored.push({ model, score });
		}
		scored.sort((a, b) => {
			if (a.score !== b.score) return a.score - b.score;
			const localDelta = Number(modelIsLocal(registry, b.model)) - Number(modelIsLocal(registry, a.model));
			if (localDelta) return localDelta;
			const authDelta = Number(modelNeedsAuth(registry, b.model)) - Number(modelNeedsAuth(registry, a.model));
			if (authDelta) return authDelta;
			return `${a.model.provider}/${a.model.id}`.localeCompare(`${b.model.provider}/${b.model.id}`);
		});
		return scored.slice(0, Math.max(1, limit)).map((entry) => toModelLike(registry, entry.model, current));
	}

	modelProviders(): { provider: string; count: number; local: boolean; needsAuth: boolean }[] {
		const ctx = this.tryPiContext();
		if (!ctx) return [];
		const registry: ModelRegistryLike = ctx.modelRegistry;
		const groups = new Map<string, { count: number; local: boolean; needsAuth: boolean }>();
		for (const model of this.allChatModels(registry)) {
			const provider = String(model.provider ?? "");
			if (!provider) continue;
			const group = groups.get(provider) ?? { count: 0, local: false, needsAuth: modelNeedsAuth(registry, model) };
			group.count += 1;
			group.local = group.local || modelIsLocal(registry, model);
			groups.set(provider, group);
		}
		return [...groups.entries()]
			.map(([provider, group]) => ({ provider, ...group }))
			.sort((a, b) => Number(b.local) - Number(a.local) || Number(a.needsAuth) - Number(b.needsAuth) || b.count - a.count || a.provider.localeCompare(b.provider));
	}

	async setModelByKey(key: string): Promise<{ ok: boolean; error?: Localized; resolved?: string; custom?: { id: string; template: string } }> {
		const ctx = this.tryPiContext();
		if (!ctx) return { ok: false, error: L("pi에 활성 세션이 없어요", "pi has no live session") };
		const wanted = key.trim();
		const separator = wanted.indexOf("/");
		const provider = separator > 0 ? wanted.slice(0, separator) : wanted;
		const modelId = separator > 0 ? wanted.slice(separator + 1) : "";
		if (!modelId) return { ok: false, error: L(`모델 id가 없어요: ${wanted} · provider/id 형태로 입력하세요`, `no model id in ${wanted} · write it as provider/id`) };
		const all = this.allChatModels(ctx.modelRegistry);
		const lower = wanted.toLowerCase();
		// pi's model store marks "track the latest" entries with a leading ~; users type the plain id.
		const plain = (value: string): string => value.toLowerCase().replace(/^~/, "");
		const exact = all.find((candidate) => candidate.provider === provider && (candidate.id === modelId || plain(candidate.id) === plain(modelId)));
		// Aggregator ids carry the manufacturer *inside* the id: what looks like the provider in
		// `nvidia/nemotron-3.5-super-vl:free` is part of an openrouter id. Match the whole string.
		const byId = exact ? undefined : all.find((candidate) => plain(candidate.id) === plain(lower));
		const target = exact ?? byId;
		if (target) {
			try {
				const ok = await this.pi.setModel(target as never);
				if (!ok) return { ok: false, error: L("🔑 이 provider의 인증 설정이 필요해요 (pi 터미널에서 /login)", "🔑 this provider needs signing in — /login in the pi terminal") };
				return { ok: true, resolved: `${target.provider}/${target.id}` };
			} catch (error) {
				return { ok: false, error: errorMessage(error) };
			}
		}
		// An id pi has never heard of is still usable when a provider can be worked out: take the shape of
		// a sibling model so brand new, renamed, private, or unlisted ids can be typed straight in.
		const known = all.some((candidate) => candidate.provider === provider);
		const aggregator = known ? undefined : inferAggregatorProvider(all);
		const providerForClone = known ? provider : aggregator;
		if (!providerForClone) {
			return { ok: false, error: L(`🚫 provider를 모르겠어요: ${provider} · /model <provider>/<id> 또는 /model <검색어>로 찾아보세요`, `🚫 unknown provider ${provider} · try /model <provider>/<id> or search with /model <term>`) };
		}
		// An inferred aggregator keeps the manufacturer: an openrouter id *is* `nvidia/nemotron…:free`.
		const cloneId = providerForClone === provider ? modelId : wanted;
		const siblings = all.filter((candidate) => candidate.provider === providerForClone);
		const family = siblings.find((candidate) => candidate.id.split("/")[0] === cloneId.split("/")[0]);
		const template = family ?? siblings.find((candidate) => candidate.id.includes("/")) ?? siblings[0];
		if (!template) return { ok: false, error: L(`🚫 model not found: ${key} · provider를 모르겠어요 (/model)`, `🚫 model not found: ${key} · unknown provider (/model)`) };
		try {
			const ok = await this.pi.setModel({ ...template, id: cloneId, name: cloneId } as never);
			if (!ok) return { ok: false, error: L("🔑 이 provider의 인증 설정이 필요해요 (pi 터미널에서 /login)", "🔑 this provider needs signing in — /login in the pi terminal") };
			return { ok: true, resolved: `${providerForClone}/${cloneId}`, custom: { id: cloneId, template: `${template.provider}/${template.id}` } };
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	thinkingLevel(): string {
		return this.pi.getThinkingLevel();
	}

	setThinkingLevel(level: string): { ok: boolean; error?: Localized } {
		if (!THINKING_LEVELS.includes(level)) return { ok: false, error: L(`모르는 thinking 레벨: ${level}`, `unknown thinking level: ${level}`) };
		try {
			this.pi.setThinkingLevel(level as (typeof THINKING_LEVEL_VALUES)[number]);
			return { ok: true };
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	listTools(): { name: string; active: boolean; description?: string }[] {
		const active = new Set(this.pi.getActiveTools());
		const tools: { name: string; active: boolean; description?: string }[] = [];
		// pi owns this list; skip anything malformed instead of crashing the whole keyboard.
		for (const tool of this.pi.getAllTools()) {
			const name = typeof tool?.name === "string" && tool.name ? tool.name : undefined;
			if (!name) continue;
			tools.push({ name, active: active.has(name), description: typeof tool.description === "string" ? tool.description : undefined });
		}
		return tools.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
	}

	setActiveTools(names: string[]): void {
		this.pi.setActiveTools(names);
	}

	listCommands(): { name: string; description?: string; source: string }[] {
		const commands: { name: string; description?: string; source: string }[] = [];
		for (const command of this.pi.getCommands()) {
			const name = typeof command?.name === "string" && command.name ? command.name : undefined;
			if (!name) continue;
			commands.push({ name, description: typeof command.description === "string" ? command.description : undefined, source: String(command.source ?? "pi") });
		}
		return commands;
	}

	contextUsage() {
		return this.tryPiContext()?.getContextUsage();
	}

	sessionInfo(): SessionInfoLike {
		const manager = this.piContext().sessionManager;
		const entries = manager.getEntries();
		return {
			id: manager.getSessionId(),
			file: manager.getSessionFile(),
			dir: manager.getSessionDir(),
			cwd: manager.getCwd(),
			entries: entries.length,
			messages: entries.filter((entry) => entry.type === "message").length,
			startedAt: manager.getHeader()?.timestamp,
		};
	}

	listSessionFiles(limit: number): { path: string; id: string; label: string; current: boolean; project: boolean; projectLabel?: string }[] {
		const ctx = this.tryPiContext();
		if (!ctx) return [];
		const manager = ctx.sessionManager;
		const currentId = manager.getSessionId();
		const dir = manager.getSessionDir();
		const parent = dirname(dir);
		// pi stores sessions per project (<agentDir>/sessions/<project>/x.jsonl). Telegram users want
		// recent sessions the way the terminal picker shows them, so merge sibling projects.
		const root = basename(parent) === "sessions" ? parent : dir;
		const byId = new Map<string, SessionSummary>();
		for (const session of [...listSessions(dir, { limit }), ...listSessions(root, { limit })]) {
			if (!byId.has(session.id)) byId.set(session.id, session);
		}
		const sameProject = (session: SessionSummary) => !session.cwd || sameLocation(session.cwd, manager.getCwd());
		const sessions = [...byId.values()].sort((a, b) => Number(sameProject(b)) - Number(sameProject(a)) || b.modifiedAt - a.modifiedAt);
		return sessions.slice(0, limit).map((session) => {
			const project = sameProject(session);
			return {
				path: session.path,
				id: session.id,
				label: session.name ?? session.firstPrompt?.replace(/\s+/g, " ").slice(0, 60) ?? session.id,
				current: session.id === currentId,
				project,
				projectLabel: project || !session.cwd ? undefined : basename(session.cwd).slice(0, 14),
			};
		});
	}

	listPromptEntries(limit: number): { entryId: string; text: string; timestamp: string }[] {
		const ctx = this.tryPiContext();
		if (!ctx) return [];
		return listPromptEntries(
			ctx.sessionManager.getEntries().map((entry) => ({ id: entry.id, type: entry.type, timestamp: entry.timestamp, message: (entry as { message?: unknown }).message })),
			limit,
		);
	}

	listTreeEntries(limit: number): { entryId: string; label: string; timestamp: string; current: boolean }[] {
		const ctx = this.tryPiContext();
		if (!ctx) return [];
		const leafId = ctx.sessionManager.getLeafId();
		return ctx.sessionManager
			.getEntries()
			.slice(-limit)
			.reverse()
			.map((entry) => {
				const message = (entry as { message?: { role?: string; content?: unknown } }).message;
				const preview = message ? textPreview(message.content) : "";
				const label = preview
					? `${message?.role}: ${preview}`
					: entry.type === "model_change"
						? `model → ${(entry as { modelId?: string }).modelId ?? "?"}`
						: entry.type === "compaction"
							? "compaction"
							: entry.type;
				return { entryId: entry.id, label: truncate(label.replace(/\s+/g, " "), 60), timestamp: entry.timestamp, current: entry.id === leafId };
			});
	}

	async runShell(command: string, timeoutMs = 120_000): Promise<ShellResult> {
		const ctx = this.piContext();
		const windows = process.platform === "win32" && !/^(bash|sh|zsh)\b/.test(command);
		const result = windows
			? await this.pi.exec("powershell", ["-NoProfile", "-Command", command], { cwd: ctx.cwd, timeout: timeoutMs })
			: await this.pi.exec("bash", ["-lc", command], { cwd: ctx.cwd, timeout: timeoutMs });
		return { stdout: result.stdout, stderr: result.stderr, code: result.code, killed: result.killed, truncated: result.truncated };
	}

	sessionFilePath(): string | undefined {
		return this.tryPiContext()?.sessionManager.getSessionFile();
	}

	uptimeMs(): number {
		return Date.now() - this.startedAt;
	}

	botName(): string {
		return this.bot?.username ? `@${this.bot.username}` : "pi-telegram";
	}

	// --------------------------------------------------------- Hub: tokens

	/**
	 * Callback data for an inline keyboard button. Telegram sends `callback_data` back verbatim,
	 * so the button carries the short server-side token prefixed with `t:`; the lookup helpers
	 * accept either form.
	 */
	createToken(action: CallbackAction, chatId: number, answer?: CallbackEntry["answer"]): string {
		// Random, not sequential: a counter hands anyone who can send a callback the whole button space.
		const token = randomBytes(9).toString("base64url");
		this.tokens.set(token, { action, chatId, createdAt: Date.now(), answer });
		this.pruneTokens();
		return `${CALLBACK_PREFIX}${token}`;
	}

	peekToken(token: string): CallbackEntry | undefined {
		return this.tokens.get(stripCallbackPrefix(token));
	}

	dropToken(token: string): void {
		this.tokens.delete(stripCallbackPrefix(token));
	}

	keepToken(token: string): void {
		const entry = this.tokens.get(stripCallbackPrefix(token));
		if (entry) entry.createdAt = Date.now();
	}

	private pruneTokens(): void {
		const now = Date.now();
		for (const [token, entry] of this.tokens) if (now - entry.createdAt > TOKEN_TTL_MS) this.tokens.delete(token);
		if (this.tokens.size <= MAX_TOKENS) return;
		const oldest = [...this.tokens.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt).slice(0, this.tokens.size - MAX_TOKENS);
		for (const [token] of oldest) this.tokens.delete(token);
	}

	// ---------------------------------------------------------- Hub: pairing

	noteTelegramInput(text: string): void {
		this.echoes.set(normalize(text), Date.now());
		if (this.echoes.size <= 120) return;
		const cutoff = Date.now() - ECHO_TTL_MS;
		for (const [key, at] of this.echoes) if (at < cutoff) this.echoes.delete(key);
	}

	wasTelegramInput(text: string): boolean {
		const value = normalize(text);
		const at = this.echoes.get(value);
		if (at != null) return Date.now() - at < ECHO_TTL_MS;
		// pi can append its own notes to the text we forwarded ("[Image omitted: …]", pasted files),
		// so a Telegram prompt that only grew a trailing bracketed note is still our own echo.
		for (const [key, when] of this.echoes) {
			if (Date.now() - when > ECHO_TTL_MS) continue;
			if (!value.startsWith(key)) continue;
			const extra = value.slice(key.length).trim();
			if (extra.length && extra.length <= 300 && extra.startsWith("[")) return true;
		}
		return false;
	}

	chats(): number[] {
		// A group that was paired while groups were allowed stops receiving anything the moment they
		// are not: the transcript must not leak into a room the operator no longer trusts.
		return this.cfg.chats.filter((chat) => chat.type === undefined || chat.type === "private" || this.cfg.allowGroups).map((chat) => chat.chatId);
	}

	isPaired(chatId: number): boolean {
		return this.cfg.chats.some((chat) => chat.chatId === chatId);
	}

	labelFor(chatId: number): string {
		return this.cfg.chats.find((chat) => chat.chatId === chatId)?.label ?? this.chatTitles.get(chatId) ?? `chat ${chatId}`;
	}

	/**
	 * What language this chat hears us in. Their own choice wins, then the configured default (which an
	 * upgrade sets to Korean so nobody's phone changes under them), then what Telegram says their client
	 * speaks. English is the fallback: it is the language the documentation is written in.
	 */
	lang(chatId: number): Lang {
		const record = this.cfg.chats.find((chat) => chat.chatId === chatId);
		return record?.lang ?? this.cfg.language ?? record?.tgLang ?? this.seenLang.get(chatId) ?? "en";
	}

	setLang(chatId: number, lang: Lang | undefined): void {
		const record = this.cfg.chats.find((chat) => chat.chatId === chatId);
		if (!record) return;
		record.lang = lang;
		this.save();
	}

	langSource(chatId: number): "chat" | "config" | "telegram" | "default" {
		const record = this.cfg.chats.find((chat) => chat.chatId === chatId);
		if (record?.lang) return "chat";
		if (this.cfg.language) return "config";
		if (record?.tgLang || this.seenLang.get(chatId)) return "telegram";
		return "default";
	}

	/**
	 * Output that belongs to no one chat — pi's terminal status line, mostly. The config decides if it
	 * says anything; otherwise the first paired chat speaks for the operator, and with no chats at all
	 * the terminal keeps the Korean this bridge has printed since the first commit.
	 */
	defaultLang(): Lang {
		if (this.cfg.language) return this.cfg.language;
		const first = this.cfg.chats[0];
		return first ? this.lang(first.chatId) : "ko";
	}

	pairThisChat(chatId: number): void {
		this.addChat(chatId, this.chatTitles.get(chatId) ?? this.cfg.chats.find((chat) => chat.chatId === chatId)?.label ?? `chat ${chatId}`);
	}

	unpairChat(chatId: number): boolean {
		const before = this.cfg.chats.length;
		this.cfg.chats = this.cfg.chats.filter((chat) => chat.chatId !== chatId);
		if (this.cfg.chats.length === before) return false;
		// Revoke every button that chat was ever handed, or a revoked chat keeps live controls.
		for (const [token, entry] of this.tokens) if (entry.chatId === chatId) this.tokens.delete(token);
		this.questions.dropChat(chatId);
		this.drafts.discard(chatId);
		writeConfigNow(this.cfg);
		return true;
	}

	pendingChats(): { chatId: number; code: string; label: string }[] {
		return [...this.pending.values()].map((entry) => ({ chatId: entry.chatId, code: entry.code, label: entry.label }));
	}

	pairedChats(): { chatId: number; label: string; addedAt: number }[] {
		return this.cfg.chats.map((chat) => ({ chatId: chat.chatId, label: chat.label ?? this.chatTitles.get(chat.chatId) ?? `chat ${chat.chatId}`, addedAt: chat.addedAt }));
	}

	verbosity(): 0 | 1 | 2 {
		return this.cfg.verbosity;
	}

	setWorkingNotice(text: string | undefined): void {
		this.refreshStatus(text);
	}

	typing(chatId: number): void {
		void this.bot?.sendChatAction(chatId, "typing");
	}

	/**
	 * Register the "/" autocomplete menu and then read it back. A more specific scope overrides the
	 * default one, so another program using the same bot token can leave *its* command list in front of
	 * the user; detecting that is the only way to explain a menu that doesn't match `/help`.
	 */
	private async registerMenu(bot: TelegramBot): Promise<void> {
		this.menuShadowed = false;
		try {
			await bot.setMyCommands(TELEGRAM_MENU);
			await bot.setMyCommands(TELEGRAM_MENU, { type: "all_private_chats" });
			const served = await bot.getMyCommands({ type: "all_private_chats" });
			// A Bot API that answers with anything other than a list (a proxy, an older endpoint) must
			// not take the bridge down — the menu is a nicety, not a startup requirement.
			this.menuServed = (Array.isArray(served) ? served : []).map((entry) => String(entry?.command ?? "")).filter(Boolean);
			const ours = TELEGRAM_MENU.map((entry) => entry.command);
			this.menuShadowed = ours.some((name) => !this.menuServed.includes(name));
			if (this.menuShadowed) {
				const foreign = this.menuServed.filter((name) => !ours.includes(name));
				this.notifyUi(
					this.eventCtx,
					pick(
						this.defaultLang(),
						`telegram 메뉴가 다른 프로그램에 의해 덮어써졌어요 — 같은 토큰을 쓰는 다른 pi/브리지 프로세스를 끄고 /tg menu 로 다시 등록하세요 (다른 목록 ${foreign.length}개: ${foreign.slice(0, 6).join(", ")})`,
						`the telegram command menu is shadowed by another program — stop the other pi/bridge sharing this token and re-register with /tg menu (foreign list ${foreign.length}: ${foreign.slice(0, 6).join(", ")})`,
					),
					"warning",
				);
			}
		} catch (error) {
			this.dbg("menu registration failed", errorMessage(error));
		}
	}

	refreshMenu(): Promise<{ registered: number; served: string[]; shadowed: boolean }> {
		if (!this.bot) return Promise.resolve({ registered: 0, served: [], shadowed: false });
		return this.registerMenu(this.bot).then(() => ({ registered: TELEGRAM_MENU.length, served: [...this.menuServed], shadowed: this.menuShadowed }));
	}

	bridgeStats(): {
		uptimeMs: number;
		calls: number;
		avgMs: number;
		maxMs: number;
		slow: { method: string; ms: number }[];
		throttled: { at: number; method: string; retryAfter: number }[];
		promptToRunMs: number[];
		polls: { count: number; avgHoldMs: number };
		menu: { registered: number; served: number; shadowed: boolean };
	} {
		const telegram = this.bot?.stats();
		return {
			uptimeMs: this.connectedAt ? Date.now() - this.connectedAt : 0,
			calls: telegram?.count ?? 0,
			avgMs: telegram?.avgMs ?? 0,
			maxMs: telegram?.maxMs ?? 0,
			slow: telegram?.slow ?? [],
			throttled: telegram?.throttled ?? [],
			promptToRunMs: [...this.turnDelays],
			polls: telegram?.polls ?? { count: 0, avgHoldMs: 0 },
			menu: { registered: TELEGRAM_MENU.length, served: this.menuServed.length, shadowed: this.menuShadowed },
		};
	}

	/**
	 * Never swallow a bridge failure: pi shows the message, the stack goes to the log so a real
	 * crash (bad pi object shape, etc.) can actually be diagnosed.
	 */
	reportError(where: string, error: unknown): void {
		const detail = errorMessage(error);
		this.lastError = `${where}: ${detail}`;
		const stack = error instanceof Error ? error.stack : undefined;
		console.error(`pi-telegram: ${where} failed: ${redactSecrets(detail)}${stack ? `\n${redactSecrets(stack)}` : ""}`);
		this.notifyUi(this.eventCtx, `pi-telegram ${where} failed: ${redactSecrets(detail)}`, "warning");
		if (this.lastErrorShownAt.get(where) !== Date.now()) {
			this.lastErrorShownAt.set(where, Date.now());
			void this.broadcast(`⚠️ <i>${escapeHtml(redactSecrets(`${where}: ${detail}`))}</i>`, { markdown: false, silent: true }).catch(() => undefined);
		}
	}

	private chatsSummary(): string | undefined {
		const chats = this.pairedChats();
		return chats.length ? chats.map((chat) => `${chat.chatId} ${chat.label}`).join(" | ") : undefined;
	}

	private statusLine(): string {
		return `telegram bridge: ${this.connectedNow ? `connected as ${this.botName()}` : "stopped"} · chats ${this.cfg.chats.length} · detail ${this.cfg.verbosity} · drafts ${this.cfg.streaming ? "on" : "off"}${this.cfg.token ? " · token saved" : ""}`;
	}

	/** Every pi window with this extension loaded, and which one is allowed to poll. */
	private rosterLine(): string {
		const roster = this.bridgeRoster();
		const here: BridgeSession = { ...this.me, label: this.sessionLabel() || this.me.label, connected: this.connectedNow, holding: this.holdsBridge, heartbeat: Date.now() };
		const others = roster.sessions.filter((session) => session.owner !== this.me.owner);
		const who = (session: BridgeSession) =>
			`${session.owner === this.me.owner ? "▸ " : "  "}${session.label || "pi"} · pid ${session.pid} · ${session.connected ? "connected" : session.owner === this.me.owner ? "off here" : "waiting"} · ${Math.max(0, Math.round((Date.now() - session.heartbeat) / 1000))}s ago`;
		const lines = [
			this.connectedNow
				? `telegram bridge: this window (${here.label}) holds it — /telegram off lets it go`
				: `telegram bridge: this window is ${this.userTurnedOff ? "off" : "waiting"} — held by ${roster.holder ? describeOwner(roster.holder) : "nobody"}`,
			`pi sessions with telegram loaded: ${roster.sessions.length}`,
			who(here),
			...others.map(who),
		];
		return lines.join(String.fromCharCode(10));
	}

	private refreshStatus(running?: string): void {
		const ctx = this.tryPiContext();
		if (!ctx) return;
		const lang = this.defaultLang();
		if (this.connectedNow) {
			ctx.ui.setStatus("telegram-bridge", `🟢 tg ${this.botName()} · ${this.cfg.chats.length} chats${running ? ` · ${running}` : ""}`);
			return;
		}
		// "stopped" is not one state. A window a person switched off, and a window somebody else took the
		// bot from, look the same apart from the reason — and the reason is what to type next.
		const holder = readState(this.leaseFile).bridge;
		const why = this.userTurnedOff
			? pick(lang, "tg 꺼짐 (/telegram on)", "tg off (/telegram on)")
			: holder && !sameWindow(holder, this.me)
				? pick(lang, "tg 다른 pi 창 사용 중 (/telegram on)", "tg another pi window has it (/telegram on)")
				: pick(lang, "tg 꺼짐", "tg stopped");
		ctx.ui.setStatus("telegram-bridge", `🔴 ${why}`);
	}

	save(): void {
		saveConfig(this.cfg);
	}
}

// ------------------------------------------------------------------ helpers

/** A model as pi's registry hands it over; models.json entries leave `type` unset. */
type RegistryModel = { provider: string; id: string; name?: string; type?: string; baseUrl?: string; contextWindow?: number; reasoning?: boolean };

/** The slice of pi's model registry the bridge needs, so the helpers below stay simple to type. */
type ModelRegistryLike = {
	getAvailable(): RegistryModel[];
	getAll(): RegistryModel[];
	getProvider(provider: string): { baseUrl?: string } | undefined;
	getProviderAuthStatus(provider: string): { configured?: boolean };
};

// models.json entries carry no `type`, so pi's local/custom models must not be judged by it.
function isUsableModel(model: RegistryModel | undefined): model is RegistryModel {
	return !!model && typeof model.id === "string" && model.id !== "" && (!model.type || model.type === "chat");
}

/**
 * Aggregators embed the manufacturer in the model id (`openrouter` ids look like
 * `anthropic/claude-sonnet-4.5`), so an id typed without the provider name can still be resolved.
 * Only inferred when it is unambiguous — a guess would switch a different provider by accident.
 */
function inferAggregatorProvider(models: RegistryModel[]): string | undefined {
	const counts = new Map<string, number>();
	for (const model of models) if (model.id.includes("/")) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
	if (counts.has("openrouter")) return "openrouter";
	if (counts.size === 1) return [...counts.keys()][0];
	return undefined;
}

function modelBaseUrl(registry: ModelRegistryLike, model: RegistryModel): string {
	return String(model.baseUrl ?? registry.getProvider(String(model.provider ?? ""))?.baseUrl ?? "");
}

function modelIsLocal(registry: ModelRegistryLike, model: RegistryModel): boolean {
	return isLocalEndpoint(modelBaseUrl(registry, model), String(model.provider ?? ""));
}

/** pi sees no credentials for this provider — a run with it would need pi-side `/login`. */
function modelNeedsAuth(registry: ModelRegistryLike, model: RegistryModel): boolean {
	if (modelIsLocal(registry, model)) return false;
	try {
		return registry.getProviderAuthStatus(String(model.provider ?? "")).configured !== true;
	} catch {
		return false;
	}
}

function toModelLike(registry: ModelRegistryLike, model: RegistryModel, current?: string): ModelLike {
	const key = `${model.provider}/${model.id}`;
	return {
		key,
		provider: model.provider,
		id: model.id,
		name: model.name || model.id,
		contextWindow: model.contextWindow,
		reasoning: model.reasoning,
		current: key === current,
		local: modelIsLocal(registry, model),
		needsAuth: modelNeedsAuth(registry, model),
	};
}

const LOCAL_HOST_RE =
	/^(localhost|\[[0-9a-f:]*::1\]|::1|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/i;
// Providers named after a local runner are local even when the URL is oddly built.
const LOCAL_PROVIDER_RE = /(local|ollama|llama[-_.]?cpp|llama[-_.]?server|lmstudio|vllm|koboldcpp|text[-_.]?generation|oobabooga|jan\b|cactus)/i;

/**
 * Does this model come from a server on the machine or LAN? pi treats such a provider as having no
 * credentials, which hides llama.cpp/ollama/lmstudio models from its "available" list — the bridge
 * needs its own idea of local to keep them reachable.
 */
function isLocalEndpoint(baseUrl: string, provider: string): boolean {
	const raw = baseUrl.trim();
	if (raw) {
		try {
			if (LOCAL_HOST_RE.test(new URL(raw).hostname)) return true;
		} catch {
			if (LOCAL_HOST_RE.test(raw.replace(/^https?:\/\//, "").split(/[/:]/)[0] ?? "")) return true;
		}
	}
	return raw !== "" && LOCAL_PROVIDER_RE.test(`${provider} ${raw}`);
}

function displayName(user: { username?: string; first_name?: string }): string {
	return user.username ? `@${user.username}` : (user.first_name ?? "bot");
}

/** Compare paths across separators and drive letters: pi stores session cwds from any platform. */
type CompactionReason = "manual" | "threshold" | "overflow";

/**
 * pi tells us what triggered a compaction; the chat should not have to guess. Each label is a phrase
 * that reads on its own, because it stands on a line of its own in the notice.
 */
function compactionReasonLabel(reason: CompactionReason, lang: Lang): string {
	if (reason === "manual") return "/compact";
	return reason === "threshold"
		? pick(lang, "컨텍스트 임계값에 도달해서 자동 압축", "compacted automatically at the context threshold")
		: pick(lang, "컨텍스트를 넘겨서 자동 압축 후 재시도", "the context overflowed — compacted, then the turn retried");
}

/**
 * pi already says what went wrong, and its text usually starts with its own "Compaction failed:".
 * We print 실패 one line above, so keeping that prefix tells the user the same thing twice.
 */
function cleanCompactionError(message?: string): string | undefined {
	if (!message) return undefined;
	const cleaned = message.trim().replace(/^(?:compaction|compact)\s+failed\s*[:.–-]?\s*/i, "");
	return cleaned || undefined;
}

function sameLocation(a: string, b: string): boolean {
	const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	return norm(a) === norm(b);
}

type SendDetails = { sent: number; error?: string };
type AskDetails = { answered: boolean; answer?: string };

function sendDetails(sent: number, error?: string): SendDetails {
	return { sent, ...(error ? { error } : {}) };
}

function askDetails(answered: boolean, answer?: string): AskDetails {
	return { answered, ...(answer != null ? { answer } : {}) };
}

/** A Telegram file name ends up in the model prompt: keep it to one harmless line. */
function safeFileName(value: string): string {
	const cleaned = value.replace(/[^\p{L}\p{N} .()\[\]_-]+/gu, " ").replace(/\s+/g, " ").trim();
	return cleaned.slice(0, 120) || "attachment";
}

function randomCode(): string {
	// CSPRNG: Math.random() is seedable, and this code is the gate into a shell-capable session.
	return String(randomInt(PAIR_CODE_RANGE[0], PAIR_CODE_RANGE[1]));
}

function normalize(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

function textPreview(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	for (const block of content as { type?: string; text?: string }[]) {
		if (block?.type === "text" && block.text) return block.text;
	}
	return "";
}

const TEXT_EXTENSIONS = /\.(md|txt|json|jsonl|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|ps1|bat|sql|html|css|scss|csv|tsv|xml|ini|cfg|conf|env|diff|patch|log|vue|svelte|lua|pl|r|toml)$/i;

function isTextLike(fileName: string | undefined, mime: string): boolean {
	if (mime.startsWith("text/")) return true;
	if (/^application\/(json|yaml|x-sh|javascript|typescript)/.test(mime)) return true;
	return fileName ? TEXT_EXTENSIONS.test(fileName) : false;
}

/** Split already-rendered HTML on newline boundaries so tags stay intact. */
function splitHtmlChunks(html: string, limit: number): string[] {
	const trimmed = html.replace(/\s+$/g, "");
	if (!trimmed) return [];
	if (trimmed.length <= limit) return [trimmed];
	const pieces: string[] = [];
	let current = "";
	for (const line of trimmed.split("\n")) {
		for (const piece of splitLongLine(line, limit)) {
			if (current.length + piece.length + 1 > limit) {
				if (current) pieces.push(current);
				current = piece;
			} else {
				current = current ? `${current}\n${piece}` : piece;
			}
		}
	}
	if (current) pieces.push(current);
	return pieces;
}
