import { useEffect, useRef, useState } from "react";
import { io, type Socket } from "socket.io-client";
import {
  AssistantRuntimeProvider,
  useAui,
  useLocalRuntime,
  useRemoteThreadListRuntime,
  type AssistantRuntime,
  type ChatModelAdapter,
} from "@assistant-ui/react";
import { createLocalStorageAdapter } from "@assistant-ui/core/react";
import type { TitleGenerationAdapter } from "@assistant-ui/core/react";
import logo from "@/assets/logo.svg";
import { Thread } from "@/components/assistant-ui/thread";
import { ThreadListSidebar } from "@/components/assistant-ui/threadlist-sidebar";
import { UploadImageAttachmentAdapter } from "@/components/assistant-ui/upload-image-adapter";
import { useAppViewport } from "@/hooks/use-app-viewport";
import {
  blobToDataUri,
  dataUriToBlob,
  expandIdbRefs,
  getImage,
  idbKeyOf,
  isIdbRef,
  putImage,
  resolveImageUrl,
  shrinkObjectUrls,
} from "@/lib/image-store";
import {
  ModelSelector,
  type ModelOption,
} from "@/components/assistant-ui/model-selector";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";

/** 可选"模型"列表（演示用，实际都由后台真人回复） */
const MODELS: readonly ModelOption[] = [
  {
    id: "little-sunbee-5.3",
    name: "Little Sunbee 5.3",
    description: "轻量模型",
  },
  {
    id: "super-sunbee-5.5",
    name: "Super Sunbee 5.5",
    description: "顶级最强大脑",
  },
  {
    id: "fuck-image-2.1",
    name: "Fuck‑Image 2.1",
    description: "图像识别与生图模型",
  },
];

/** 访客的会话 ID：localStorage 持久化，同一浏览器始终是同一个访客 */
function getVisitorSessionId(): string {
  let sid = localStorage.getItem("chattt-session-id");
  if (!sid) {
    sid = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem("chattt-session-id", sid);
  }
  return sid;
}

/** 最后收到的助手消息时间（用于识别断线期间漏掉的后台回复） */
const LAST_ASSISTANT_AT_KEY = "chattt:last-assistant-at";
/** 当前打开的会话 remoteId，刷新后自动恢复，避免刷新后丢失当前对话视图 */
const ACTIVE_THREAD_KEY = "chattt:active-thread";

type ServerMsg = {
  id?: string;
  from: string;
  type: string;
  text?: string;
  imageUrl?: string;
  imageKey?: string; // 图片在本端 IndexedDB 的 key（双端同 key）
  imageData?: string; // 传输用 dataURI 本体，接收后落 IndexedDB
  audioKey?: string; // 语音在本端 IndexedDB 的 key
  audioData?: string; // 传输用 dataURI 本体
  duration?: number; // 语音时长（秒）
  at: number;
};

/** 消息唯一 key：优先服务端 id，缺失时退回时间戳 */
function serverMsgKey(m: ServerMsg): string {
  return m.id && m.id.length > 0 ? m.id : String(m.at);
}

function readLastAssistantAt(): number {
  return Number(localStorage.getItem(LAST_ASSISTANT_AT_KEY) ?? 0);
}

/** 单向推进水位，避免较早的消息把已记录的时间戳写小 */
function setLastAssistantAt(at: number): void {
  if (!Number.isFinite(at) || at <= 0) return;
  if (at > readLastAssistantAt()) {
    localStorage.setItem(LAST_ASSISTANT_AT_KEY, String(at));
  }
}

function readRestorableThreadId(): string | undefined {
  try {
    const id = localStorage.getItem(ACTIVE_THREAD_KEY);
    if (!id) return undefined;
    const threads: Array<{ remoteId?: string; status?: string }> = JSON.parse(
      localStorage.getItem("chattt:threads") ?? "[]",
    );
    if (
      threads.some(
        (thread) => thread.remoteId === id && thread.status !== "archived",
      )
    ) {
      return id;
    }
  } catch {
    /* 本地存储损坏时退回新建会话 */
  }
  localStorage.removeItem(ACTIVE_THREAD_KEY);
  return undefined;
}

/** 本地存储消息是否对应某条服务端消息（兼容旧版 srv-<id> 与新版 metadata） */
function messageHasServerKey(message: unknown, key: string): boolean {
  if (!message || typeof message !== "object") return false;
  const record = message as {
    id?: unknown;
    metadata?: { custom?: Record<string, unknown> };
  };
  return (
    record.id === `srv-${key}` || record.metadata?.custom?.chatttMsgKey === key
  );
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function repositoryContainsServerKey(remoteId: string, key: string): boolean {
  try {
    const raw = localStorage.getItem(`chattt:messages:${remoteId}`);
    if (!raw) return false;
    const repo = JSON.parse(raw) as {
      messages?: Array<{ message?: unknown }>;
    };
    return (repo.messages ?? []).some((item) =>
      messageHasServerKey(item?.message, key),
    );
  } catch {
    return false;
  }
}

function repositoryContainsMessageId(
  remoteId: string,
  messageId: string,
): boolean {
  try {
    const raw = localStorage.getItem(`chattt:messages:${remoteId}`);
    if (!raw) return false;
    const repo = JSON.parse(raw) as {
      messages?: Array<{ message?: { id?: unknown } }>;
    };
    return (repo.messages ?? []).some(
      (item) => item?.message?.id === messageId,
    );
  } catch {
    return false;
  }
}

async function waitForStoredServerKey(
  remoteId: string,
  key: string,
  timeoutMs = 2000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (repositoryContainsServerKey(remoteId, key)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

function findStoredThreadForServerKey(key: string): string | null {
  try {
    const threads: Array<{ remoteId?: string }> = JSON.parse(
      localStorage.getItem("chattt:threads") ?? "[]",
    );
    for (const thread of threads) {
      if (!thread.remoteId) continue;
      if (repositoryContainsServerKey(thread.remoteId, key)) {
        return thread.remoteId;
      }
    }
  } catch {
    /* 忽略损坏的本地存储 */
  }
  return null;
}

/** 把服务器消息转成本地线程存储的 content parts（兜底落库用） */
function serverMsgToContent(m: ServerMsg): Array<Record<string, unknown>> {
  if (m.type === "image") {
    return [
      {
        type: "image",
        image: m.imageUrl ?? (m.imageKey ? `idb://${m.imageKey}` : ""),
      },
    ];
  }
  if (m.type === "audio") {
    return [
      {
        type: "data",
        name: "voice-message",
        data: {
          ref: m.imageUrl ?? (m.audioKey ? `idb://${m.audioKey}` : ""),
          duration: m.duration ?? 0,
        },
      },
    ];
  }
  return [{ type: "text", text: m.text ?? "" }];
}

type PushedContent = ReadonlyArray<
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly image: string }
  | {
      readonly type: "data";
      readonly name: "voice-message";
      readonly data: { readonly ref: string; readonly duration: number };
    }
>;

/** 准备可立即渲染的推送消息内容：媒体先落本端 IndexedDB，再转成展示引用 */
async function preparePushedContent(
  m: ServerMsg,
): Promise<PushedContent | null> {
  if (m.type === "image") {
    if (m.imageKey && m.imageData) {
      try {
        await putImage(m.imageKey, dataUriToBlob(m.imageData));
      } catch {
        /* IndexedDB 写入失败时仍尝试使用原引用 */
      }
    }
    const ref = m.imageKey ? `idb://${m.imageKey}` : (m.imageUrl ?? "");
    let displayUrl = "";
    if (ref) {
      if (isIdbRef(ref)) {
        try {
          displayUrl = await resolveImageUrl(ref);
        } catch {
          /* 解析失败时退回 dataURI */
        }
      } else {
        displayUrl = ref;
      }
    }
    if (!displayUrl && m.imageData) displayUrl = m.imageData;
    if (!displayUrl) return null;
    return [{ type: "image", image: displayUrl }];
  }
  if (m.type === "audio") {
    if (m.audioKey && m.audioData) {
      try {
        await putImage(m.audioKey, dataUriToBlob(m.audioData));
      } catch {
        /* 忽略写入失败，保持消息其余部分可显示 */
      }
    }
    const ref = m.audioKey ? `idb://${m.audioKey}` : (m.imageUrl ?? "");
    return [
      {
        type: "data",
        name: "voice-message",
        data: { ref, duration: m.duration ?? 0 },
      },
    ];
  }
  const text = m.text ?? "";
  return text.trim() ? [{ type: "text", text }] : null;
}

async function waitForThreadReady(
  thread: AssistantRuntime["thread"],
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (thread.getState().isLoading && Date.now() < deadline) {
    await sleep(20);
  }
}

/**
 * 等待当前会话的进行中回复彻底结束并写入历史。
 * 若在流式回复期间插入一条新消息，runtime 会把新消息挂到尚未落库的
 * 流式消息后面，流式消息结束时再写入会导致 localStorage 里父子顺序错乱、
 * 刷新后新消息丢失，因此必须先等本轮生成收尾。
 */
async function waitForThreadSettled(
  runtime: AssistantRuntime,
  timeoutMs = 120000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = runtime.thread.getState();
    if (!state.isRunning) {
      const last = state.messages.at(-1);
      const remoteId = runtime.threads.mainItem.getState().remoteId;
      if (
        !last ||
        !remoteId ||
        repositoryContainsMessageId(remoteId, last.id)
      ) {
        return;
      }
    }
    await sleep(30);
  }
}

/**
 * 把后台推送消息实时追加到当前会话并等待持久化完成。
 * 成功返回 true；返回 false 时由调用方走本地存储合并 + reload 兜底。
 */
async function appendPushedToCurrentThread(
  runtime: AssistantRuntime,
  m: ServerMsg,
): Promise<boolean> {
  const key = serverMsgKey(m);
  try {
    await runtime.threads.getLoadThreadsPromise();
    await waitForThreadReady(runtime.thread);
    await waitForThreadSettled(runtime);
    const thread = runtime.thread;
    const existing = thread
      .getState()
      .messages.some((message) => messageHasServerKey(message, key));
    let remoteId: string | undefined =
      runtime.threads.mainItem.getState().remoteId;
    if (existing) {
      if (!remoteId) {
        ({ remoteId } = await runtime.threads.mainItem.initialize());
      }
      return remoteId
        ? await waitForStoredServerKey(remoteId, key, 1000)
        : false;
    }

    const content = await preparePushedContent(m);
    if (!content || content.length === 0) {
      // 无可展示内容的坏消息视为已消费，避免每次重连反复补收
      return true;
    }

    const wasEmpty = thread.getState().messages.length === 0;
    ({ remoteId } = await runtime.threads.mainItem.initialize());
    if (!remoteId) return false;

    thread.append({
      role: "assistant",
      content,
      createdAt: new Date(m.at),
      startRun: false,
      metadata: { custom: { chatttMsgKey: key } },
    });

    const persisted = await waitForStoredServerKey(remoteId, key);
    if (!persisted) return false;

    if (wasEmpty) {
      try {
        await runtime.threads.mainItem.rename("来自后台的消息…");
      } catch {
        /* 标题只是锦上添花，失败不影响消息展示 */
      }
    }
    return true;
  } catch (error) {
    console.error("[ChatTtt] 实时追加推送消息失败", error);
    return false;
  }
}

/** 把漏掉的后台回复合并进本地会话存储；返回目标会话 remoteId（失败返回 null） */
function mergeMissedReplies(missed: ServerMsg[]): string | null {
  try {
    const threads: {
      remoteId: string;
      status?: string;
      title?: string;
    }[] = JSON.parse(localStorage.getItem("chattt:threads") ?? "[]");

    // 访客还没发过消息（threads 为空）：新建一个会话承接后台主动发来的消息
    if (!threads.length) {
      const newId = `__LOCALID_${Math.random().toString(36).slice(2, 9)}`;
      threads.push({
        remoteId: newId,
        status: "regular",
        title: "来自后台的消息…",
      });
      localStorage.setItem("chattt:threads", JSON.stringify(threads));
    }

    // 目标：消息最新的会话
    let targetId = threads[0].remoteId;
    let targetAt = 0;
    for (const t of threads) {
      try {
        const repo = JSON.parse(localStorage.getItem(`chattt:messages:${t.remoteId}`) ?? "{}");
        const last = repo.messages?.at(-1);
        const at = last ? Date.parse(last.message.createdAt) : 0;
        if (at > targetAt) {
          targetAt = at;
          targetId = t.remoteId;
        }
      } catch {
        /* 忽略损坏的会话存储 */
      }
    }

    const key = `chattt:messages:${targetId}`;
    const repo = JSON.parse(localStorage.getItem(key) ?? "{}");
    const list: { parentId: string | null; message: Record<string, unknown> }[] =
      repo.messages ?? [];
    // 按服务端消息 key 去重：同一条服务器消息只落一次（兼容旧版 srv-id）
    const existingIds = new Set(list.map((x) => String(x.message.id)));
    let added = false;
    for (const m of missed) {
      const serverKey = serverMsgKey(m);
      if (
        list.some((item) =>
          messageHasServerKey(item.message, serverKey),
        ) ||
        existingIds.has(`srv-${serverKey}`)
      ) {
        continue;
      }
      const id = `srv-${serverKey}`;
      list.push({
        parentId: list.length ? (list[list.length - 1].message.id as string) : null,
        message: {
          id,
          createdAt: new Date(m.at).toISOString(),
          role: "assistant",
          content: serverMsgToContent(m),
          // assistant 消息必须带 status 才会被存储适配器解析
          status: { type: "complete", reason: "stop" },
          attachments: [],
          metadata: { custom: { chatttMsgKey: serverKey } },
        },
      });
      existingIds.add(id);
      added = true;
    }
    if (!added) return null;
    repo.messages = list;
    repo.headId = list.length ? list[list.length - 1].message.id : undefined;
    localStorage.setItem(key, JSON.stringify(repo));
    return targetId;
  } catch {
    return null;
  }
}

/**
 * 模型适配器：把用户发出的消息经 Socket.io 转给后台真人；
 * 真人的回复通过 socket 事件回流，以流式形式追加到当前运行。
 */
const createSocketAdapter = (
  getSocket: () => Socket | null,
  consumedKeys: Set<string>,
): ChatModelAdapter => ({
  async *run({ messages, abortSignal }) {
    const socket = getSocket();
    const last = messages[messages.length - 1];
    const textPart = last?.content.find((p) => p.type === "text");

    // 图片提取：assistant-ui 把附件放在 message.attachments（其 content 含 image part），
    // 老版本/部分路径也可能直接放进 content，两处都取
    const attachmentParts = (
      (last as { attachments?: ReadonlyArray<{ content?: ReadonlyArray<{ type: string; image?: string }> }> })
        ?.attachments ?? []
    ).flatMap((a) => a.content ?? []);
    const images = [
      ...(last?.content ?? []).filter((p) => p.type === "image"),
      ...attachmentParts.filter((p) => p.type === "image"),
    ].map((p) => String((p as { image?: string }).image));

    if (!socket) {
      yield { content: [{ type: "text", text: "（服务未连接，请稍后重试）" }] };
      return;
    }

    // 语音消息（录音按钮产生）：从本端 IndexedDB 取出本体发送。
    // 与文字/图片一致：发完后同样挂起等待真人回复（思考动画 + 回复直接渲染，不整页刷新）
    const voicePart = (last?.content ?? []).find(
      (p) => (p as { type?: string; name?: string }).type === "data" &&
             (p as { name?: string }).name === "voice-message",
    ) as { data?: { ref?: string; duration?: number } } | undefined;
    if (voicePart?.data) {
      const { ref, duration } = voicePart.data;
      let imageKey: string | undefined;
      let imageData: string | undefined;
      if (ref && isIdbRef(ref)) {
        imageKey = idbKeyOf(ref);
        const blob = await getImage(imageKey);
        imageData = blob ? await blobToDataUri(blob) : undefined;
      }
      socket.emit("visitor:message", {
        type: "audio",
        imageUrl: ref,
        audioKey: imageKey,
        audioData: imageData,
        duration,
      });
      // 不 return：继续走下面的等待回复流程
    }

    // 发送给后台：每张图片单独一条消息
    for (const raw of images) {
      // 图片本体存本端 IndexedDB（引用 idb://key）；
      // 发送时从 IndexedDB 取出转 dataURI 附带，接收方落自己的 IndexedDB
      let imageKey: string | undefined;
      let imageData: string | undefined;
      let imageUrl: string | undefined;
      if (isIdbRef(raw)) {
        imageKey = idbKeyOf(raw);
        const blob = await getImage(imageKey);
        imageData = blob ? await blobToDataUri(blob) : undefined;
      } else {
        imageUrl = raw;
      }
      socket.emit("visitor:message", {
        type: "image",
        imageUrl,
        imageKey,
        imageData,
      });
    }
    if (textPart && textPart.text.trim()) {
      socket.emit("visitor:message", { type: "text", text: textPart.text });
    }
    // 语音也算已发送的消息（否则纯语音会被提前 return，无法进入等待回复）
    if (!textPart?.text?.trim() && !images.length && !voicePart?.data) return;

    // 等待真人回复（流式：这里按整条接收；后台逐条发时前端自然分段）
    const reply = await new Promise<
      {
        from: string;
        type: string;
        text?: string;
        imageUrl?: string;
        imageKey?: string;
        imageData?: string;
        audioKey?: string;
        audioData?: string;
        duration?: number;
      } | null
    >((resolve) => {
        const onMessage = (payload: { message: ServerMsg & { at?: number } }) => {
          if (payload.message.from !== "assistant") return;
          // 同步标记已由等待回复的请求认领，全局兜底队列据此跳过，避免双写
          consumedKeys.add(serverMsgKey(payload.message));
          if (consumedKeys.size > 512) {
            const oldest = consumedKeys.values().next().value;
            if (oldest !== undefined) consumedKeys.delete(oldest);
          }
          if (payload.message.at) {
            setLastAssistantAt(payload.message.at);
          }
          cleanup();
          resolve(payload.message);
        };
        const onAbort = () => {
          cleanup();
          resolve(null);
        };
        // 后台无人在线：服务器立即回 visitor:error
        const onError = () => {
          cleanup();
          resolve({ from: "system", type: "error" });
        };
        const cleanup = () => {
          socket.off("visitor:new-message", onMessage);
          socket.off("visitor:error", onError);
          abortSignal?.removeEventListener("abort", onAbort);
        };
        socket.on("visitor:new-message", onMessage);
        socket.on("visitor:error", onError);
        abortSignal?.addEventListener("abort", onAbort);
      },
    );

    if (reply && (reply as { from?: string }).from === "system") {
      // 后台离线：抛错走 assistant-ui 预设的网络错误提示（与真实网络断连同款样式与文案）
      throw new TypeError("Failed to fetch");
    }

    if (!reply || abortSignal?.aborted) return;

    // 打字机效果输出真人回复
    if (reply.type === "image") {
      // 图片本体落本端 IndexedDB；显示用 blob URL（可通过 assistant-ui 校验）
      let ref = reply.imageUrl ?? "";
      if (reply.imageKey && reply.imageData) {
        await putImage(reply.imageKey, dataUriToBlob(reply.imageData));
        ref = `idb://${reply.imageKey}`;
      }
      const displayUrl = await resolveImageUrl(ref);
      yield {
        content: [
          { type: "text", text: "" },
          { type: "image", image: displayUrl },
        ],
      };
      return;
    }
    if (reply.type === "audio") {
      // 语音回复：本体落本端 IndexedDB，渲染为语音气泡
      let ref = reply.imageUrl ?? "";
      if (reply.audioKey && reply.audioData) {
        await putImage(reply.audioKey, dataUriToBlob(reply.audioData));
        ref = `idb://${reply.audioKey}`;
      }
      yield {
        content: [
          {
            type: "data",
            name: "voice-message",
            data: { ref, duration: reply.duration ?? 0 },
          },
        ],
      };
      return;
    }
    const full = reply.text ?? "";
    let acc = "";
    for (const char of full) {
      if (abortSignal?.aborted) return;
      acc += char;
      yield { content: [{ type: "text", text: acc }] };
      await new Promise((r) => setTimeout(r, 12 + Math.random() * 20));
    }
  },
});

/** 会话命名规则：跟随最新的用户文本消息，>10 字符截断加 ...，≤10 显示全文 */
const TITLE_GENERATOR: TitleGenerationAdapter = {
  async generateTitle(messages) {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const text = lastUser?.content.find((p) => p.type === "text")?.text ?? "";
    const trimmed = text.trim();
    if (!trimmed) return "新对话";
    return trimmed.length > 10 ? `${trimmed.slice(0, 10)}...` : trimmed;
  },
};

/** 浏览器本地存储适配器：会话与消息持久化，刷新不丢 */
const storageAdapter = createLocalStorageAdapter({
  storage: {
    // 读取时把 idb:// 引用展开成 blob URL；写入时把 blob URL 还原为 idb:// 引用
    getItem: async (key) => {
      const raw = localStorage.getItem(key);
      if (!raw || key.startsWith("chattt:messages:")) {
        return raw ? await expandIdbRefs(raw) : raw;
      }
      return raw;
    },
    setItem: async (key, value) => {
      localStorage.setItem(key, shrinkObjectUrls(value));
    },
    removeItem: async (key) => localStorage.removeItem(key),
  },
  prefix: "chattt:",
  titleGenerator: TITLE_GENERATOR,
});

function useAppRuntime() {
  const socketRef = useRef<Socket | null>(null);

  // 建立 Socket 连接（Vite dev 走 proxy，生产同域）
  if (!socketRef.current) {
    socketRef.current = io("/", { autoConnect: true });
  }
  const [consumedKeys] = useState<Set<string>>(() => new Set());
  const adapterRef = useRef<ChatModelAdapter>(
    createSocketAdapter(() => socketRef.current, consumedKeys),
  );
  const [initialThreadId] = useState<string | undefined>(() =>
    readRestorableThreadId(),
  );

  // 外层：本地持久化会话列表（新建/重命名/删除/切换，刷新不丢）
  // 内层：本地运行时（Socket 回复 + 语音 + 图片附件），自动继承外层的历史存储
  const runtime = useRemoteThreadListRuntime({
    adapter: storageAdapter,
    allowNesting: true,
    initialThreadId,
    onThreadIdChange: (threadId) => {
      if (threadId) {
        localStorage.setItem(ACTIVE_THREAD_KEY, threadId);
      } else {
        localStorage.removeItem(ACTIVE_THREAD_KEY);
      }
    },
    runtimeHook: function RuntimeHook() {
      return useLocalRuntime(adapterRef.current, {
        adapters: {
          attachments: new UploadImageAttachmentAdapter(),
        },
      });
    },
  });

  useEffect(() => {
    const socket = socketRef.current;
    if (!socket) return;

    let disposed = false;
    let pushQueue: Promise<void> = Promise.resolve();

    const ingest = async (message: ServerMsg) => {
      if (disposed) return;
      const ok = await appendPushedToCurrentThread(runtime, message);
      if (disposed) return;
      if (ok) {
        setLastAssistantAt(message.at);
        return;
      }
      // 实时追加失败时，沿用本地存储合并 + 整页 reload 兜底，保证消息最终可见
      const targetId = mergeMissedReplies([message]);
      if (targetId) {
        setLastAssistantAt(message.at);
        sessionStorage.setItem("chattt:reopen-thread", targetId);
        window.location.reload();
        return;
      }
      if (findStoredThreadForServerKey(serverMsgKey(message))) {
        setLastAssistantAt(message.at);
        return;
      }
      console.error("[ChatTtt] 推送消息处理失败", message.id ?? message.at);
    };

    const enqueue = (message: ServerMsg) => {
      const key = serverMsgKey(message);
      pushQueue = pushQueue
        .then(async () => {
          if (disposed) return;
          // 正在等待回复的请求已同步认领这条消息，跳过全局追加避免重复
          if (consumedKeys.delete(key)) return;
          await ingest(message);
        })
        .catch((error) => {
          console.error("[ChatTtt] 推送消息队列异常", error);
        });
    };

    socket.emit("visitor:join", { sessionId: getVisitorSessionId() });

    // 断线重连/冷启动后：用服务器返回的历史补齐漏掉的后台回复
    const onJoined = ({ messages: history }: { messages?: ServerMsg[] }) => {
      if (!Array.isArray(history)) return;
      const lastAt = readLastAssistantAt();
      const missed = history
        .filter(
          (m) =>
            m &&
            m.from === "assistant" &&
            typeof m.at === "number" &&
            m.at > lastAt,
        )
        .sort((a, b) => a.at - b.at);
      for (const message of missed) enqueue(message);
    };
    socket.on("visitor:joined", onJoined);

    // 全局兜底：后台主动推送的消息（当前没有会话运行在等待回复）
    const onPushed = (payload: { message?: ServerMsg }) => {
      const message = payload?.message;
      if (!message || message.from !== "assistant") return;
      enqueue(message);
    };
    socket.on("visitor:new-message", onPushed);

    // 发消息时通知后台"正在输入"
    const onConnect = () => {
      socket.emit("visitor:join", { sessionId: getVisitorSessionId() });
    };
    socket.on("connect", onConnect);

    return () => {
      disposed = true;
      socket.off("connect", onConnect);
      socket.off("visitor:joined", onJoined);
      socket.off("visitor:new-message", onPushed);
    };
  }, [runtime, consumedKeys]);

  return runtime;
}

/** 刷新后自动恢复到收到消息的会话（配合 sessionStorage 标记） */
function ReopenThread() {
  const aui = useAui();
  useEffect(() => {
    const id = sessionStorage.getItem("chattt:reopen-thread");
    if (!id) return;
    sessionStorage.removeItem("chattt:reopen-thread");
    let cancelled = false;
    const trySwitch = async () => {
      // 等线程列表加载完成后再切换，最多重试若干次
      for (let i = 0; i < 20 && !cancelled; i++) {
        try {
          await aui.threads.getLoadThreadsPromise();
          await aui.threads.switchToThread(id, { unarchive: true });
          return;
        } catch {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    };
    void trySwitch();
    return () => {
      cancelled = true;
    };
  }, [aui]);
  return null;
}

function ChatShell() {
  const [modelId] = [MODELS[0].id];

  return (
    <SidebarProvider className="min-h-0">
      <div className="app-viewport flex w-full pr-0.5">
        <ThreadListSidebar />
        <SidebarInset>
          <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3">
            <SidebarTrigger />
            <img src={logo} alt="ChatTtt AI" className="size-6 rounded-md bg-white p-0.5 ring-1 ring-border" />
            <ModelSelector models={MODELS} defaultValue={modelId} variant="ghost" size="sm" searchable />
          </header>
          <div className="flex-1 overflow-hidden">
            <Thread />
          </div>
        </SidebarInset>
      </div>
    </SidebarProvider>
  );
}

export default function App() {
  useAppViewport();
  const runtime = useAppRuntime();

  // 刷新后先应用持久化的主题，避免闪白
  useEffect(() => {
    const saved = localStorage.getItem("chattt-theme");
    if (
      saved === "dark" ||
      (saved !== "light" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches)
    ) {
      document.documentElement.classList.add("dark");
    }
  }, []);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ReopenThread />
      <ChatShell />
    </AssistantRuntimeProvider>
  );
}
