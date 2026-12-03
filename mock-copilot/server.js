// Mock of the whole Copilot Studio side, for local development without a Microsoft environment:
//
//   POST /token                      → our token server (accepts fake dev portal tokens)
//   /v3/directline/*                 → a minimal Direct Line API (polling mode)
//   3 front agents                   → public / client / candidate canned replies
//   Ticketing Agent                  → one shared function all three call; logs the HubSpot ticket it WOULD create
//
// The widget code is identical against this mock and against real Copilot Studio: only the
// token server's response (domain + webSocket) differs. NOT for production.

import express from "express";
import cors from "cors";
import multer from "multer";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT ?? 8787);
const BASE = `http://localhost:${PORT}`;
const app = express();
app.use(cors());
app.use(express.json({ limit: "20kb" }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── Token server (mock) ──────────────────────────────────────────────────────────────
/** Direct Line token → { audience, userId } */
const tokens = new Map();

function identify(authHeader) {
  const t = authHeader?.replace(/^Bearer\s+/i, "");
  if (t === "dev-token-client") return { audience: "client", userId: "dl_client_dev", authenticated: true };
  if (t === "dev-token-candidate") return { audience: "candidate", userId: "dl_candidate_dev", authenticated: true };
  if (t) return null; // unknown token → reject, like the real server
  return { audience: "public", userId: `dl_${randomUUID()}`, authenticated: false };
}

app.post("/token", (req, res) => {
  // Audience comes from the portal token, NOT from requestedAudience (that's only a hint).
  const who = identify(req.get("Authorization"));
  if (!who) return res.status(401).json({ error: "Invalid portal token" });
  const token = `mock-dl-${randomUUID()}`;
  tokens.set(token, who);
  res.json({ token, domain: `${BASE}/v3/directline`, webSocket: false, ...who });
});

// ─── Minimal Direct Line v3 (polling) ─────────────────────────────────────────────────
/** conversationId → { audience, userId, activities[], ticketRef? } */
const conversations = new Map();

function auth(req, res) {
  const who = tokens.get(req.get("Authorization")?.replace(/^Bearer\s+/i, ""));
  if (!who) res.status(403).json({ error: { code: "BadArgument", message: "Invalid token" } });
  return who;
}

function botSays(convId, activity) {
  const c = conversations.get(convId);
  c.activities.push({
    id: `${convId}|${c.activities.length}`,
    timestamp: new Date().toISOString(),
    from: { id: `vetting-${c.audience}-agent`, role: "bot" },
    conversation: { id: convId },
    ...activity,
  });
}

app.post("/v3/directline/conversations", (req, res) => {
  const who = auth(req, res);
  if (!who) return;
  const conversationId = randomUUID();
  conversations.set(conversationId, { ...who, activities: [] });
  res.status(201).json({ conversationId, token: req.get("Authorization").slice(7), expires_in: 3600 });
});

app.post("/v3/directline/tokens/refresh", (req, res) => {
  if (!auth(req, res)) return;
  res.json({ token: req.get("Authorization").slice(7), expires_in: 3600 });
});

app.get("/v3/directline/conversations/:id/activities", (req, res) => {
  if (!auth(req, res)) return;
  const c = conversations.get(req.params.id);
  if (!c) return res.status(404).end();
  const from = Number(req.query.watermark || 0);
  res.json({ activities: c.activities.slice(from), watermark: String(c.activities.length) });
});

// Attachments: the Direct Line client POSTs multipart/form-data with one "activity" part (JSON) and
// one "file" part per attachment. Real Copilot Studio reads images when "File uploads" is turned on.
/** fileId → { buffer, type, name } (in memory, mock only) */
const files = new Map();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 4 } });

app.post("/v3/directline/conversations/:id/upload", upload.any(), async (req, res) => {
  const who = auth(req, res);
  if (!who) return;
  const convId = req.params.id;
  const c = conversations.get(convId);
  if (!c) return res.status(404).end();
  if (req.query.userId !== who.userId) return res.status(400).json({ error: "userId does not match token" });

  const parts = req.files ?? [];
  const activityPart = parts.find((p) => p.fieldname === "activity");
  const activity = activityPart ? JSON.parse(activityPart.buffer.toString("utf8")) : { type: "message" };
  const attachments = parts
    .filter((p) => p.fieldname === "file")
    .map((p) => {
      const fileId = randomUUID();
      files.set(fileId, { buffer: p.buffer, type: p.mimetype, name: p.originalname });
      return { contentType: p.mimetype, contentUrl: `${BASE}/files/${fileId}`, name: p.originalname, size: p.size };
    });

  const id = `${convId}|${c.activities.length}`;
  c.activities.push({ ...activity, attachments, id, from: { id: who.userId }, conversation: { id: convId } });
  (c.uploads ??= []).push(...attachments);
  res.json({ id });
  void frontAgent(convId, { ...activity, attachments }).catch((e) => console.error(e));
});

app.get("/files/:fileId", (req, res) => {
  const f = files.get(req.params.fileId);
  if (!f) return res.status(404).end();
  res.type(f.type).send(f.buffer);
});

app.post("/v3/directline/conversations/:id/activities", (req, res) => {
  const who = auth(req, res);
  if (!who) return;
  const convId = req.params.id;
  const c = conversations.get(convId);
  if (!c) return res.status(404).end();
  // Like real Direct Line: the token is bound to one user id.
  if (req.body?.from?.id !== who.userId) return res.status(400).json({ error: "from.id does not match token" });

  const id = `${convId}|${c.activities.length}`;
  c.activities.push({ ...req.body, id, conversation: { id: convId } });
  res.json({ id });
  void frontAgent(convId, req.body).catch((e) => console.error(e));
});

// ─── Designated ticket intents ───────────────────────────────────────────────────────
// From "Support Agent – Intent Recognition & Automated Ticket Creation Framework".
// When one of these matches, the agent does NOT answer or troubleshoot: it collects the
// mandatory details and creates a ticket. Order matters: the first match wins, so the more
// specific intents (AccessNI, ACIC, DBS driving licence, references) come before general ones.
//
// queryType / checkType are the HubSpot dropdown labels from "HubSpot ticket parameters".
// In Copilot Studio these are FIXED values set by each intent's topic, never generated by AI.
// TODO(VETTING): confirm the queryType mapping, especially pricing, wrong check and reference status.
const INTENTS = [
  {
    id: "acic_status",
    re: /\bacic\b/i,
    // Exception: ACIC status gets the approved standard response instead of a ticket.
    acicResponse: true,
  },
  {
    id: "accessni",
    label: "AccessNI enquiry",
    re: /access\s?ni/i,
    queryType: "Other",
    checkType: "AccessNI",
  },
  {
    id: "dbs_driving_licence",
    label: "Driving licence issue – DBS check",
    re: /(driving|driver'?s?)\s*licen[cs]e.*(dbs|accept|mismatch|error|reject|valid|submit|match)|(dbs).*(driving|driver'?s?)\s*licen[cs]e/i,
    queryType: "Data - Unable to submit",
    checkType: "N/A or Not Advised", // DBS level unknown from chat; team sets it
  },
  {
    id: "referee_response",
    label: "Referee response – consent / additional information",
    re: /(additional|further|more)\s+(consent|info|information|details)|(consent).*(candidate|reference)|clarify.*candidate|candidate.*(clarify|update their)/i,
    queryType: "Reference - Referee requesting info/consent",
    category: "Referee",
  },
  {
    id: "reference_update",
    label: "Reference check / referee update & amendments",
    re: /\breferee\b|\breference\b/i,
    queryType: "Reference - Update details",
    checkType: "Referencing",
  },
  {
    id: "pricing",
    label: "Pricing & cost enquiry",
    re: /pric|cost|quote|discount|invoice|charge|fee|surcharge|how much|payment/i,
    queryType: "Other",
    route: "Sales",
    // Pricing collects Full Name, official email and Company Name instead of the standard two.
    pricing: true,
  },
  {
    id: "certificate_result",
    label: "Certificate / result issue",
    re: /certificate|\bresults?\b|completed.*can'?t see/i,
    queryType: "Check - Result query",
  },
  {
    id: "cancellation",
    label: "Check cancellation / withdrawal",
    re: /cancel|withdraw|stop the check|no longer (wish|want|need)|don'?t need/i,
    queryType: "Check - Change status",
  },
  {
    id: "wrong_check",
    label: "Incorrect check / wrong application",
    re: /wrong (check|application|type|verification)|incorrect check|check (on my portal )?is incorrect|change (the )?(type of )?check|different check type/i,
    queryType: "Check - Change status",
  },
  {
    id: "personal_details",
    label: "Personal details / application amendments",
    re: /wrong name|date of birth|personal (details|information)|change my (address|name|surname)|surname|amend my details|correct the details|mistake on my application/i,
    queryType: "Data - Names issue",
  },
  {
    id: "document_acceptability",
    label: "Expired passport / document acceptability",
    re: /passport|driving licen[cs]e instead|identity documents?|\bid\b.*(accept|use)|alternative documents?|document.*acceptable|which documents|right to work/i,
    queryType: "Data - ID / documents issue",
  },
  {
    id: "document_rejection",
    label: "Document rejection / validation",
    re: /(document|id|proof of address).*(reject|declin|not (been )?accepted|isn'?t being accepted|invalid|fail)|won'?t accept my document/i,
    queryType: "Data - ID / documents issue",
  },
  {
    id: "document_upload",
    label: "Document upload / attachment issue / locked check",
    re: /upload|attach|locked/i,
    queryType: "Data - Unable to submit",
  },
  {
    id: "access_token",
    label: "Access token expired",
    re: /access token|login token|token (has )?expired/i,
    queryType: "Portal - Login issue",
  },
  {
    id: "password_link",
    label: "Password reset / check link issue",
    re: /password|reset link|check link|verification link|\blink\b.*(work|error|redirect|expired)|error page|redirect/i,
    queryType: "Check - Link problem",
  },
  {
    id: "check_status",
    label: "Check status update",
    re: /update on my|status|progress|pending|taking so long|been completed|when will|any updates?/i,
    queryType: "Check - Status query",
  },
];

// TODO(VETTING): replace with the approved standard ACIC status response.
const ACIC_RESPONSE =
  "ACIC checks are processed by the Australian Criminal Intelligence Commission. [Approved ACIC status response to be supplied by VETTING.]";

const detectIntent = (text) => INTENTS.find((i) => i.re.test(text));

// Non-ticket answers the mock still gives for anything that isn't a designated intent.
const CANNED = {
  public: [
    [/dbs/i, "A **Basic DBS** check usually takes a few days; Standard and Enhanced checks can take longer. I can't promise a turnaround for a specific case.", false, ["What's the difference between DBS levels?", "Talk to a person"]],
    [/check/i, "We offer Referencing, DBS (Basic, Standard, Enhanced), Right to Work, Identity Verification, Credit and international checks. See [our services](https://www.vetting.com) for more.", false, ["DBS checks", "Right to Work", "Referencing"]],
  ],
  client: [
    [/submit/i, "If a candidate can't submit, ask them to complete every required section and try another browser. If it still fails, I can raise a ticket.", true],
    [/licen[cs]e/i, "Licence upgrades and renewals are handled by our team. I can raise a request for you.", true],
    [/log ?in/i, "Try resetting your password from the login page. If that doesn't work, I can raise a ticket.", true],
  ],
  candidate: [
    [/submit/i, "Make sure all required fields are filled in and documents are in a supported format. If it still won't submit, I can pass this to our team.", true],
  ],
};

// ─── Suggested questions (framework wording) ─────────────────────────────────────────
const ASK = {
  email:
    "Please confirm the email address registered to your account. This should be the email address where you originally received the request from us.",
  confirmEmail: (e) =>
    `Is **${e}** the email address registered to your account, where you originally received our request?`,
  employer:
    "Could you please confirm the name of the employer you are completing the verification for? If you are completing the check as an individual candidate, please let me know.",
  name: "Could you please give me your full name?",
  officialEmail: "What is your official email address?",
  company: "What is the name of your company? If you're enquiring as an individual, just say so.",
};

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const INDIVIDUAL_RE = /individual|myself|self[- ]?employed|no employer|not for an employer|n\/?a\b|not applicable/i;
const YES_RE = /^(yes|yep|yeah|correct|that'?s (right|correct)|it is)\b/i;
const NO_RE = /^(no|nope|not that|that'?s wrong)\b/i;

const chips = (...labels) => ({
  suggestedActions: { actions: labels.map((s) => ({ type: "imBack", title: s, value: s })) },
});

// ─── 3 front agents ──────────────────────────────────────────────────────────────────
async function frontAgent(convId, activity) {
  const c = conversations.get(convId);

  if (activity.type === "event" && activity.name === "startConversation") {
    c.region = activity.value?.region;
    console.log(`[${c.audience} agent] conversation started`, activity.value);
    return;
  }

  if (activity.type !== "message") return;
  botSays(convId, { type: "typing" });
  await sleep(700); // Copilot Studio doesn't stream over Direct Line; replies arrive whole.

  if (activity.attachments?.length) {
    const names = activity.attachments.map((a) => `${a.name} (${Math.ceil((a.size ?? 0) / 1024)} KB)`).join(", ");
    console.log(`[${c.audience} agent] received ${activity.attachments.length} attachment(s): ${names}`);
    botSays(convId, {
      type: "message",
      text:
        `(mock **${c.audience}** agent) Thanks, I've received your screenshot${activity.attachments.length > 1 ? "s" : ""}: ${activity.attachments.map((a) => a.name).join(", ")}. ` +
        "The real agent will look at the image. If you'd like, I can pass it to our support team.",
    });
    if (!activity.text) return;
  }

  const text = String(activity.text ?? "").trim();

  // 1. Handoff form ("Please create a support ticket…") or a typed "create a ticket" request.
  if (/create (?:a )?(?:support )?ticket/i.test(text)) return handleTicketRequest(convId, text);

  // 2. Already collecting details for a recognised intent → treat this message as the answer.
  if (c.collecting) return continueCollecting(convId, text);

  // 3. Designated ticket intent → skip troubleshooting and collect the mandatory details.
  const intent = detectIntent(text);
  if (intent?.acicResponse) {
    botSays(convId, { type: "message", text: ACIC_RESPONSE });
    return;
  }
  if (intent && !c.ticketRef) {
    c.collecting = { intent, originalQuery: text, details: {} };
    // Use details already given in this message, but an email still needs confirming as the registered one.
    const email = text.match(EMAIL_RE)?.[0];
    if (email) c.collecting.details.unconfirmedEmail = email;
    console.log(`[${c.audience} agent] recognised intent: ${intent.id}`);
    return continueCollecting(convId, null);
  }
  if (intent && c.ticketRef) {
    // Duplicate prevention: one ticket per conversation.
    botSays(convId, { type: "message", text: `I've already logged this with our team. Your reference is **${c.ticketRef}**.` });
    return;
  }

  // 4. Anything else: normal answer (the real agent uses the knowledge base).
  const hit = CANNED[c.audience].find(([re]) => re.test(text));
  if (hit) {
    const [, reply, handoff, suggestions] = hit;
    botSays(convId, { type: "message", text: reply, ...(suggestions && chips(...suggestions)) });
    if (handoff) botSays(convId, { type: "event", name: "handoffSuggested" });
  } else {
    botSays(convId, {
      type: "message",
      text: `(mock **${c.audience}** agent) The real Copilot Studio agent will answer here. You said: "${text.slice(0, 200)}"`,
    });
  }
}

/** Asks for the next missing detail, or creates the ticket once everything is collected. */
async function continueCollecting(convId, answer) {
  const c = conversations.get(convId);
  const { intent, details } = c.collecting;

  // Record the answer to whatever we asked last.
  if (answer != null) {
    const a = answer.trim();
    switch (c.collecting.asked) {
      case "confirmEmail":
        if (YES_RE.test(a)) details.email = details.unconfirmedEmail;
        else if (EMAIL_RE.test(a)) details.email = a.match(EMAIL_RE)[0];
        delete details.unconfirmedEmail;
        if (NO_RE.test(a) && !details.email) {
          botSays(convId, { type: "message", text: ASK.email });
          c.collecting.asked = "email";
          return;
        }
        break;
      case "email":
      case "officialEmail": {
        const e = a.match(EMAIL_RE)?.[0];
        if (!e) {
          botSays(convId, { type: "message", text: "That doesn't look like an email address. " + ASK[c.collecting.asked] });
          return;
        }
        details.email = e;
        break;
      }
      case "employer":
      case "company":
        if (INDIVIDUAL_RE.test(a)) details.individual = true;
        else details.employer = a;
        break;
      case "name":
        details.name = a;
        break;
    }
  }

  // Ask for whatever is still missing (only what the framework requires for this intent).
  const ask = (key, extra) => {
    c.collecting.asked = key;
    botSays(convId, { type: "message", text: typeof ASK[key] === "function" ? ASK[key](extra) : ASK[key], ...(key === "confirmEmail" && chips("Yes", "No")) });
  };
  const hasEmployer = details.employer || details.individual;

  if (intent.pricing) {
    if (!details.name) return ask("name");
    if (!details.email) return details.unconfirmedEmail ? ((details.email = details.unconfirmedEmail), continueCollecting(convId, null)) : ask("officialEmail");
    if (!hasEmployer) return ask("company");
  } else {
    if (!details.email) return details.unconfirmedEmail ? ask("confirmEmail", details.unconfirmedEmail) : ask("email");
    if (!hasEmployer) return ask("employer");
  }

  // Everything collected → create the ticket.
  const { originalQuery } = c.collecting;
  c.collecting = null;
  await createAndConfirm(convId, {
    intent,
    originalQuery,
    name: details.name,
    email: details.email,
    employer: details.individual ? null : details.employer,
    individualCandidate: !!details.individual,
  });
}

/** The "Talk to a person" form, or a typed "please create a ticket for…" request. */
async function handleTicketRequest(convId, text) {
  const c = conversations.get(convId);
  const field = (name) => text.match(new RegExp(`^${name}:\\s*(.+)$`, "im"))?.[1]?.trim();
  const email = field("Registered email") ?? field("Email") ?? text.match(EMAIL_RE)?.[0];
  const employerField = field("Employer");
  const issue = field("Issue") ?? text;
  const visitorType = field("I am a");

  if (c.audience === "public" && !capitalise(visitorType ?? text)) {
    botSays(convId, { type: "message", text: "Are you a candidate, a client or a referee?", ...chips("Candidate", "Client", "Referee") });
    return;
  }

  // Form-submitted details are explicitly labelled, so they count as confirmed.
  // A typed request without them goes through the same collection as a recognised intent.
  const intent = detectIntent(issue);
  if (!email || !employerField) {
    c.collecting = {
      intent: intent && !intent.acicResponse ? intent : { id: "general", label: "General support request", queryType: "Other" },
      originalQuery: issue,
      details: { unconfirmedEmail: email, name: field("Name") },
    };
    return continueCollecting(convId, null);
  }

  await createAndConfirm(convId, {
    intent: intent && !intent.acicResponse ? intent : { id: "general", label: "General support request", queryType: "Other" },
    originalQuery: issue,
    name: field("Name"),
    email,
    employer: INDIVIDUAL_RE.test(employerField) ? null : employerField,
    individualCandidate: INDIVIDUAL_RE.test(employerField),
    visitorType,
    region: field("Region"),
  });
}

async function createAndConfirm(convId, t) {
  const c = conversations.get(convId);
  // The FRONT agent decides Category; the Ticketing Agent never guesses it.
  const category =
    t.intent.category ??
    (c.audience === "client" ? "Client" : c.audience === "candidate" ? "Candidate" : capitalise(t.visitorType) ?? (t.intent.pricing ? "Client" : "Candidate"));
  try {
    const ticketRef = await ticketingAgent({
      conversationId: convId,
      category,
      intent: t.intent.label,
      queryType: t.intent.queryType,
      checkType: t.intent.checkType,
      route: t.intent.route ?? "Support Team",
      name: t.name,
      email: t.email,
      employer: t.employer,
      individualCandidate: t.individualCandidate,
      originalQuery: t.originalQuery,
      region: t.region ?? c.region,
      transcript: transcriptOf(c),
      attachments: (c.uploads ?? []).map((a) => a.name),
    });
    c.ticketRef = ticketRef;
    // Only confirm after the ticket exists. No promised timeframes.
    botSays(convId, { type: "message", text: `Ticket created: ${ticketRef}. Our support team will review your query and reply by email.` });
  } catch (e) {
    botSays(convId, { type: "message", text: `Ticket failed: ${e.message}. Please email support@vetting.com.` });
  }
}

/** Short, sanitised transcript for the ticket note (the real flow should also strip sensitive data). */
const transcriptOf = (c) =>
  c.activities
    .filter((a) => a.type === "message" && a.text)
    .slice(-20)
    .map((a) => `${a.from?.role === "bot" ? "Agent" : "User"}: ${String(a.text).slice(0, 500)}`)
    .join("\n");

const capitalise = (s) => {
  const m = String(s ?? "").match(/candidate|client|referee/i)?.[0];
  return m ? m[0].toUpperCase() + m.slice(1).toLowerCase() : undefined;
};

// ─── Ticketing Agent (shared by all three) ───────────────────────────────────────────
/** conversationId → ticketRef, so repeat requests reuse the ticket instead of duplicating it. */
const ticketsByConversation = new Map();
let counter = 1000;

async function ticketingAgent(input) {
  const { conversationId, category, email, employer, individualCandidate, originalQuery, region, attachments = [] } = input;
  // Framework's two mandatory details: registered email + employer (or individual candidate).
  if (!email || !(employer || individualCandidate) || !category || !originalQuery)
    throw new Error("Missing required ticket inputs");
  await sleep(600);
  if (String(email).includes("fail")) throw new Error("HubSpot unavailable (simulated)");

  const existing = ticketsByConversation.get(conversationId);
  if (existing) {
    console.log(`[ticketing agent] reusing ${existing} for conversation ${conversationId}`);
    return existing;
  }

  const ticketRef = `VET-${++counter}`;
  ticketsByConversation.set(conversationId, ticketRef);
  // What the real Power Automate flow should send to HubSpot (see Chatbot Integration Doc + HubSpot ticket parameters).
  console.log(`[ticketing agent] would create HubSpot ticket ${ticketRef}:`, {
    contact: { email, name: input.name },
    ticket: {
      subject: `External chatbot – ${input.intent}`,
      pipeline: "Support Pipeline",
      status: "New",
      source: "Chat",
      category,
      queryType: input.queryType,
      checkType: input.checkType,
      clientName: individualCandidate ? "Individual candidate" : employer, // pricing: company or "N/A"
      candidateEmail: category === "Candidate" ? email : undefined,
      route: input.route, // "Sales" for pricing, otherwise "Support Team" – confirm with VETTING
      auUkProd: region === "AU" ? "AU Prod" : region === "UK" ? "UK Prod" : undefined,
      description: `${input.intent}\n\nOriginal query: ${originalQuery}`,
      correlationId: conversationId,
    },
    note: input.transcript,
    // Real flow: upload each file to HubSpot (Files API) and attach it to the ticket note.
    attachments,
  });
  return ticketRef;
}

app.listen(PORT, () => console.log(`Mock Copilot Studio (token + Direct Line + agents) on ${BASE}`));
