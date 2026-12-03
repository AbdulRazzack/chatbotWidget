import { ConnectionStatus, DirectLine } from "botframework-directlinejs";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchDirectLineToken } from "../api/tokenClient";
import { EVENTS, type Audience, type ChatAttachment, type ChatMessage, type HandoffRequest, type WidgetConfig } from "../types";

const uid = () => Math.random().toString(36).slice(2, 10);
const REPLY_TIMEOUT_MS = 30_000;
const TICKET_TIMEOUT_MS = 120_000; // connected agent + HubSpot calls can be slow

export type ConnectionState = "connecting" | "online" | "error";

/** Minimal shape of the Bot Framework activities we care about. */
interface IncomingActivity {
  type: string;
  id?: string;
  from?: { id?: string; role?: string };
  text?: string;
  name?: string;
  value?: unknown;
  attachments?: { contentType?: string; content?: unknown; contentUrl?: string; name?: string }[];
  suggestedActions?: { actions?: { title?: string; value?: unknown }[] };
}

/** Pulls readable text out of Adaptive Cards so card-only replies still show something. */
function textFromAttachments(attachments: IncomingActivity["attachments"]): string {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const n = node as Record<string, unknown>;
    if (n.type === "TextBlock" && typeof n.text === "string") out.push(n.text);
    for (const v of Object.values(n)) if (typeof v === "object") walk(v);
  };
  for (const a of attachments ?? []) {
    if (a.contentType === "application/vnd.microsoft.card.adaptive") walk(a.content);
  }
  return out.join("\n");
}

/**
 * Finds a ticket reference in an agent's reply, e.g. "Ticket created: 453011158252" (HubSpot)
 * or "VET-1002" (local mock). Front agents are instructed to repeat the Ticket Agent's
 * "Ticket created: <id>" line, but we also accept looser phrasings.
 */
export function findTicketRef(text: string): string | null {
  if (!/ticket|reference/i.test(text)) return null;
  const m = text.match(/\b(VET-\d+|\d{6,})\b/);
  return m ? m[1] : null;
}

export const isTicketFailure = (text: string) =>
  /ticket failed|could(?:n'?t| not) (?:create|log|raise)/i.test(text);

/**
 * Turns the handoff form into the chat message the front agent passes to the Ticket Agent.
 * Field names match the Support Agent Intent Recognition & Ticket Creation Framework:
 * registered portal email + employer (or individual candidate) are the two mandatory details.
 */
export function handoffMessage(req: HandoffRequest): string {
  const employer = req.individualCandidate ? "Individual candidate" : req.employer.trim();
  return [
    "Please create a support ticket for me.",
    req.name.trim() ? `Name: ${req.name.trim()}` : null,
    `Registered email: ${req.email.trim()}`,
    employer ? `Employer: ${employer}` : null,
    req.visitorType ? `I am a: ${req.visitorType}` : null,
    req.region ? `Region: ${req.region}` : null,
    `Issue: ${req.issue.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");
}

interface PendingTicket {
  resolve: (ticketRef: string) => void;
  reject: (err: Error) => void;
  timer: number;
}

/**
 * One Direct Line conversation with the Copilot Studio front agent chosen by the token server.
 * Copilot Studio doesn't stream over Direct Line, so we show a typing indicator until the reply arrives.
 */
export function useConversation(config: WidgetConfig, greeting: string) {
  const [messages, setMessages] = useState<ChatMessage[]>([{ id: "greeting", role: "assistant", text: greeting }]);
  const [state, setState] = useState<ConnectionState>("connecting");
  const [audience, setAudience] = useState<Audience>(config.audience);
  const [waitingForReply, setWaitingForReply] = useState(false);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [handoffSuggested, setHandoffSuggested] = useState(false);

  const dlRef = useRef<DirectLine | null>(null);
  const userIdRef = useRef<string>("");
  const pendingTicketRef = useRef<PendingTicket | null>(null);
  const replyTimerRef = useRef<number | undefined>(undefined);

  const addMessage = useCallback((role: ChatMessage["role"], text: string, attachments?: ChatAttachment[]) => {
    setMessages((m) => [...m, { id: uid(), role, text, ...(attachments?.length ? { attachments } : {}) }]);
  }, []);

  const stopWaiting = () => {
    window.clearTimeout(replyTimerRef.current);
    setWaitingForReply(false);
  };

  useEffect(() => {
    let cancelled = false;
    let startSent = false;
    let typingTimer: number | undefined;
    const subs: { unsubscribe(): void }[] = [];

    const handleActivity = (a: IncomingActivity) => {
      // Our own messages are echoed back by Direct Line; we already rendered them.
      if (a.from?.id === userIdRef.current) return;

      if (a.type === "typing") {
        setWaitingForReply(true);
        // Clear a stray typing indicator if no message follows.
        window.clearTimeout(typingTimer);
        typingTimer = window.setTimeout(() => setWaitingForReply(false), 20_000);
        return;
      }

      if (a.type === "event") {
        window.clearTimeout(typingTimer);
        setWaitingForReply(false);
        const value = (a.value ?? {}) as Record<string, unknown>;
        if (a.name === EVENTS.ticketCreated && typeof value.ticketRef === "string") {
          pendingTicketRef.current?.resolve(value.ticketRef);
        } else if (a.name === EVENTS.ticketFailed) {
          pendingTicketRef.current?.reject(new Error(String(value.message ?? "Ticket creation failed")));
        } else if (a.name === EVENTS.handoffSuggested) {
          setHandoffSuggested(true);
        }
        return;
      }

      if (a.type === "message") {
        const text = [a.text, textFromAttachments(a.attachments)].filter(Boolean).join("\n").trim();
        // Files the agent sends back (e.g. an image), only from https URLs.
        const files: ChatAttachment[] = (a.attachments ?? [])
          .filter((x) => typeof x.contentUrl === "string" && /^https:\/\//.test(x.contentUrl))
          .map((x) => ({ name: x.name ?? "file", contentType: x.contentType ?? "", url: x.contentUrl as string }));
        if (text || files.length) addMessage("assistant", text, files);
        window.clearTimeout(typingTimer);
        if (text && pendingTicketRef.current) {
          const ref = findTicketRef(text);
          if (ref && !isTicketFailure(text)) pendingTicketRef.current.resolve(ref);
          else if (isTicketFailure(text)) pendingTicketRef.current.reject(new Error(text));
          // Otherwise the agent is probably asking a follow-up question; keep waiting.
        }
        setSuggestions(
          (a.suggestedActions?.actions ?? [])
            .map((x) => String(x.value ?? x.title ?? ""))
            .filter(Boolean),
        );
        stopWaiting();
      }
    };

    (async () => {
      try {
        const t = await fetchDirectLineToken(config);
        if (cancelled) return;
        userIdRef.current = t.userId;
        setAudience(t.audience);

        // The DirectLine client refreshes the token automatically while the conversation is open.
        const dl = new DirectLine({ token: t.token, domain: t.domain, webSocket: t.webSocket });
        dlRef.current = dl;

        subs.push(
          dl.connectionStatus$.subscribe((status) => {
            if (status === ConnectionStatus.Online) {
              setState("online");
              if (!startSent) {
                startSent = true;
                // Gives each front agent its context. The agent's Conversation Start topic handles it.
                dl.postActivity({
                  type: "event",
                  name: EVENTS.startConversation,
                  from: { id: t.userId },
                  value: { audience: t.audience, region: config.region, pageUrl: location.href },
                } as never).subscribe({ error: () => undefined });
              }
            } else if (
              status === ConnectionStatus.FailedToConnect ||
              status === ConnectionStatus.ExpiredToken ||
              status === ConnectionStatus.Ended
            ) {
              setState("error");
            }
          }),
          dl.activity$.subscribe((a) => handleActivity(a as unknown as IncomingActivity)),
        );
      } catch {
        if (!cancelled) setState("error");
      }
    })();

    return () => {
      cancelled = true;
      subs.forEach((s) => s.unsubscribe());
      dlRef.current?.end();
      dlRef.current = null;
      window.clearTimeout(replyTimerRef.current);
      window.clearTimeout(typingTimer);
      pendingTicketRef.current?.reject(new Error("Conversation closed"));
    };
    // Re-connect only if who/where the widget is changes, not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.tokenUrl, config.authToken, config.audience, config.region, addMessage]);

  const send = useCallback(
    (text: string, files: File[] = []) => {
      const trimmed = text.trim();
      const dl = dlRef.current;
      if ((!trimmed && !files.length) || !dl || state !== "online") return;

      // Object URLs serve both the preview in the chat and the Direct Line uploader,
      // which reads each contentUrl and uploads it to /conversations/{id}/upload.
      const attachments: ChatAttachment[] = files.map((f) => ({
        name: f.name,
        contentType: f.type,
        url: URL.createObjectURL(f),
      }));

      addMessage("user", trimmed, attachments);
      setSuggestions([]);
      setWaitingForReply(true);
      window.clearTimeout(replyTimerRef.current);
      replyTimerRef.current = window.setTimeout(() => {
        setWaitingForReply(false);
        addMessage("system", "This is taking longer than usual. You can keep waiting or contact our support team.");
      }, REPLY_TIMEOUT_MS);

      dl.postActivity({
        type: "message",
        from: { id: userIdRef.current },
        text: trimmed,
        locale: navigator.language,
        ...(attachments.length && {
          attachments: attachments.map((a) => ({ contentType: a.contentType, contentUrl: a.url, name: a.name })),
        }),
      } as never).subscribe({
        error: () => {
          stopWaiting();
          addMessage(
            "system",
            attachments.length
              ? "Your image couldn't be sent. Please try again, or describe the problem in words."
              : "Your message couldn't be sent. Please check your connection and try again.",
          );
        },
      });
    },
    [addMessage, state],
  );

  /**
   * Sends the handoff form to the front agent as a normal chat message. The front agent passes
   * it to the Ticket Agent (a connected agent) and replies with "Ticket created: <id>".
   * Resolves when that reference appears (or a `ticketCreated` event arrives); rejects on a
   * failure reply, a `ticketFailed` event, or after TICKET_TIMEOUT_MS.
   */
  const requestTicket = useCallback(
    (req: HandoffRequest): Promise<string> => {
      const dl = dlRef.current;
      if (!dl) return Promise.reject(new Error("Not connected"));

      pendingTicketRef.current?.reject(new Error("Superseded"));
      return new Promise<string>((resolve, reject) => {
        const done = () => {
          window.clearTimeout(pending.timer);
          if (pendingTicketRef.current === pending) pendingTicketRef.current = null;
        };
        const pending: PendingTicket = {
          resolve: (ref) => {
            done();
            resolve(ref);
          },
          reject: (err) => {
            done();
            reject(err);
          },
          timer: window.setTimeout(() => pending.reject(new Error("Timed out waiting for ticket")), TICKET_TIMEOUT_MS),
        };
        pendingTicketRef.current = pending;

        addMessage("user", `Please pass this to the support team: ${req.issue}`);
        setSuggestions([]);
        setWaitingForReply(true);
        dl.postActivity({
          type: "message",
          from: { id: userIdRef.current },
          text: handoffMessage(req),
          locale: navigator.language,
          // Also attached as structured data, for agents that read activity.value.
          value: { kind: EVENTS.handoffRequest, ...req },
        } as never).subscribe({ error: () => pending.reject(new Error("Could not send request")) });
      });
    },
    [addMessage],
  );

  return {
    messages,
    state,
    audience,
    waitingForReply,
    suggestions,
    handoffSuggested,
    setHandoffSuggested,
    send,
    requestTicket,
    addMessage,
  };
}
