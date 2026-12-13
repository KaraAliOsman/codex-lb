import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  PlugZap,
  RefreshCw,
  Send,
  Settings2,
  Sparkles,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { toast } from "sonner";

type DotSlot = {
  slotKey: string;
  accountId: string;
  label: string;
  email: string;
  displayName: string;
  planType: string;
  accountStatus: string;
  connectionStatus: "ready" | "busy" | "oauth_connected" | "disconnected";
  oauthConnected: boolean;
  subscribed: boolean;
  subscriptionCount: number;
  activeRequests: number;
  clientId: string;
  redirectUri: string;
  mcpUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string;
  subscribePrompt: string;
  usage: {
    primaryRemainingPercent: number | null;
    secondaryRemainingPercent: number | null;
    monthlyRemainingPercent: number | null;
  };
  resetAtPrimary: string | null;
  resetAtSecondary: string | null;
  capacityCreditsPrimary: number | null;
  remainingCreditsPrimary: number | null;
  capacityCreditsSecondary: number | null;
  remainingCreditsSecondary: number | null;
};

type DotsOverview = {
  config: {
    publicBaseUrl: string;
    ownerKey: string;
    apiKey: string;
  };
  summary: {
    totalSlots: number;
    readySlots: number;
    activeRequests: number;
  };
  slots: DotSlot[];
};

type DotProgress = {
  text: string;
  idempotency_key: string;
  created_at: number;
};

type DotMessage = {
  request_id: string;
  slot_key: string;
  account_id: string;
  account_email: string;
  direction: "outbound" | "push";
  channel: string;
  prompt_text: string;
  status: "pending" | "in_progress" | "completed" | "cancelled" | "failed";
  progress: DotProgress[];
  reply_text: string | null;
  error_message: string | null;
  created_at: number;
  updated_at: number;
};

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

async function dotsFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const csrf = readCookie("codex_lb_csrf");
  if (csrf && init?.method && init.method !== "GET") {
    headers.set("X-CSRF-Token", csrf);
  }
  const res = await fetch(url, { credentials: "include", ...init, headers });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const err = await res.json();
      msg = err?.detail || err?.error?.message || msg;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

function formatReset(iso: string | null): string {
  if (!iso) return "—";
  const diffMs = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diffMs) || diffMs <= 0) return "ahora";
  const mins = Math.floor(diffMs / 60000);
  const days = Math.floor(mins / 1440);
  const hrs = Math.floor((mins % 1440) / 60);
  const remMins = mins % 60;
  if (days > 0) return `${days}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${remMins}m`;
  return `${remMins}m`;
}

function pctColor(pct: number | null): string {
  if (pct === null) return "bg-muted-foreground/40";
  if (pct >= 50) return "bg-emerald-500";
  if (pct >= 20) return "bg-amber-500";
  return "bg-rose-500";
}

function statusBadge(status: DotSlot["connectionStatus"]) {
  switch (status) {
    case "ready":
      return { label: "Listo", cls: "bg-emerald-500/15 text-emerald-500 border-emerald-500/30" };
    case "busy":
      return { label: "Trabajando", cls: "bg-amber-500/15 text-amber-500 border-amber-500/30" };
    case "oauth_connected":
      return { label: "Falta suscribir", cls: "bg-sky-500/15 text-sky-500 border-sky-500/30" };
    default:
      return { label: "Sin conectar", cls: "bg-muted text-muted-foreground border-border" };
  }
}

function CopyField({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard.writeText(value);
    setCopied(true);
    toast.success(`${label} copiado`);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="space-y-1">
      <div className="text-[11px] font-medium text-muted-foreground">{label}</div>
      <div className="flex items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1.5">
        <span className={`flex-1 truncate text-xs ${mono ? "font-mono" : ""}`} title={value}>
          {value}
        </span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded hover:bg-muted"
          title={`Copiar ${label}`}
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
    </div>
  );
}

export function DotsPage() {
  const [overview, setOverview] = useState<DotsOverview | null>(null);
  const [messages, setMessages] = useState<DotMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [publicUrlInput, setPublicUrlInput] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [setupSlotKey, setSetupSlotKey] = useState<string | null>(null);
  const [redirectUriDraft, setRedirectUriDraft] = useState("");
  const [target, setTarget] = useState<string>("auto");
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const loadAll = useCallback(async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      const [ov, msgs] = await Promise.all([
        dotsFetch<DotsOverview>("/api/dots/overview"),
        dotsFetch<{ messages: DotMessage[] }>("/api/dots/messages"),
      ]);
      setOverview(ov);
      setPublicUrlInput((prev) => (prev === "" && ov.config.publicBaseUrl ? ov.config.publicBaseUrl : prev));
      setMessages(msgs.messages);
    } catch (err) {
      if (!silent) toast.error(err instanceof Error ? err.message : "Error cargando Dots");
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(false);
    const interval = setInterval(() => void loadAll(true), 15000);
    return () => clearInterval(interval);
  }, [loadAll]);

  // Live SSE updates from Dots
  useEffect(() => {
    const es = new EventSource("/api/dots/stream", { withCredentials: true });
    const upsert = (msg: DotMessage) => {
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.request_id === msg.request_id);
        if (idx === -1) return [...prev, msg];
        const next = [...prev];
        next[idx] = msg;
        return next;
      });
    };
    es.addEventListener("message_created", (e) => {
      try {
        upsert(JSON.parse((e as MessageEvent).data));
        void loadAll(true);
      } catch {}
    });
    es.addEventListener("message_updated", (e) => {
      try {
        upsert(JSON.parse((e as MessageEvent).data));
        void loadAll(true);
      } catch {}
    });
    es.addEventListener("slot_updated", () => void loadAll(true));
    es.addEventListener("messages_cleared", () => setMessages([]));
    return () => es.close();
  }, [loadAll]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  const handleSavePublicUrl = async () => {
    setSavingConfig(true);
    try {
      const ov = await dotsFetch<DotsOverview>("/api/dots/config", {
        method: "PUT",
        body: JSON.stringify({ publicBaseUrl: publicUrlInput }),
      });
      setOverview(ov);
      toast.success("URL pública guardada");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "No se pudo guardar");
    } finally {
      setSavingConfig(false);
    }
  };

  const handleOpenSetup = (slot: DotSlot) => {
    setSetupSlotKey(slot.slotKey);
    setRedirectUriDraft(slot.redirectUri || "");
  };

  const handleSaveSlot = async (slotKey: string) => {
    try {
      const ov = await dotsFetch<DotsOverview>(`/api/dots/slots/${slotKey}`, {
        method: "PUT",
        body: JSON.stringify({ redirectUri: redirectUriDraft }),
      });
      setOverview(ov);
      toast.success(`Conector Dot #${slotKey} guardado`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Error guardando conector");
    }
  };

  const handleDisconnect = async (slotKey: string) => {
    try {
      const ov = await dotsFetch<DotsOverview>(`/api/dots/slots/${slotKey}/disconnect`, {
        method: "POST",
      });
      setOverview(ov);
      toast.success(`Dot #${slotKey} desconectado`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Error al desconectar");
    }
  };

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = prompt.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      const res = await dotsFetch<{ messages: DotMessage[] }>("/api/dots/messages", {
        method: "POST",
        body: JSON.stringify({ text, target }),
      });
      setPrompt("");
      setMessages((prev) => {
        const ids = new Set(prev.map((m) => m.request_id));
        return [...prev, ...res.messages.filter((m) => !ids.has(m.request_id))];
      });
      toast.success(
        res.messages.length > 1
          ? `Enviado en paralelo a ${res.messages.length} Dots`
          : `Enviado a Dot #${res.messages[0]?.slot_key}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "No se pudo enviar");
    } finally {
      setSending(false);
    }
  };

  const handleCancel = async (requestId: string) => {
    try {
      await dotsFetch(`/api/dots/messages/${requestId}/cancel`, { method: "POST" });
      toast.info("Solicitud cancelada");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Error al cancelar");
    }
  };

  const handleClear = async () => {
    try {
      await dotsFetch("/api/dots/messages", { method: "DELETE" });
      setMessages([]);
      toast.success("Historial limpiado");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Error limpiando historial");
    }
  };

  const activeSetupSlot = overview?.slots.find((s) => s.slotKey === setupSlotKey) ?? null;

  if (loading && !overview) {
    return (
      <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Cargando pool de Dots...
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Top Bar: Summary + Public HTTPS Tunnel URL */}
      <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-xs lg:flex-row lg:items-center lg:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <Sparkles className="h-5 w-5 text-primary" />
            <h1 className="text-lg font-semibold tracking-tight">Multi-Dot Pool</h1>
            <span className="rounded-full border bg-muted/60 px-2.5 py-0.5 text-xs font-medium">
              {overview?.summary.readySlots ?? 0}/{overview?.summary.totalSlots ?? 0} Dots listos
            </span>
            {(overview?.summary.activeRequests ?? 0) > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-xs font-medium text-amber-500">
                <Loader2 className="h-3 w-3 animate-spin" />
                {overview?.summary.activeRequests} en curso
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Usa tus 3 Dots (1 por cuenta) desde una sola pestaña con balanceo por límites estimados.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-lg border bg-background px-2.5 py-1">
            <Link2 className="h-3.5 w-3.5 text-muted-foreground" />
            <input
              type="url"
              value={publicUrlInput}
              onChange={(e) => setPublicUrlInput(e.target.value)}
              placeholder="https://tu-tunel.trycloudflare.com"
              className="w-60 bg-transparent text-xs outline-none sm:w-72"
            />
          </div>
          <button
            type="button"
            onClick={handleSavePublicUrl}
            disabled={savingConfig}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {savingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            Guardar URL
          </button>
          <button
            type="button"
            onClick={() => {
              if (overview?.config.ownerKey) {
                void navigator.clipboard.writeText(overview.config.ownerKey);
                toast.success("Owner Key copiada (úsala en la página de autorización OAuth)");
              }
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
            title="Copiar Owner Key para autorizar conectores"
          >
            <KeyRound className="h-3.5 w-3.5" />
            Owner Key
          </button>
          <button
            type="button"
            onClick={() => void loadAll(false)}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border hover:bg-muted"
            title="Actualizar límites y estado"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* 3 Accounts / Dots Grid with Live Estimated Limits */}
      <div className="grid gap-3 md:grid-cols-3">
        {(overview?.slots ?? []).map((slot) => {
          const badge = statusBadge(slot.connectionStatus);
          const p5 = slot.usage.primaryRemainingPercent;
          const p7 = slot.usage.secondaryRemainingPercent;
          return (
            <div key={slot.slotKey} className="flex flex-col justify-between gap-3 rounded-xl border bg-card p-4 shadow-xs">
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-semibold text-primary">
                        Dot #{slot.slotKey}
                      </span>
                      <span className="truncate text-sm font-medium" title={slot.email}>
                        {slot.email}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      Plan {slot.planType} · {slot.accountStatus}
                    </div>
                  </div>
                  <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>
                    {badge.label}
                  </span>
                </div>

                {/* Estimated Limits: 5h Primary & 7d Secondary */}
                <div className="space-y-2 rounded-lg bg-muted/35 p-2.5">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">Límite 5h</span>
                      <span className="font-mono font-medium">
                        {p5 !== null ? `${Math.round(p5)}%` : "—"}
                        {slot.remainingCreditsPrimary !== null && slot.capacityCreditsPrimary !== null
                          ? ` (${Math.round(slot.remainingCreditsPrimary)}/${Math.round(slot.capacityCreditsPrimary)})`
                          : ""}
                        <span className="ml-1.5 text-muted-foreground">· {formatReset(slot.resetAtPrimary)}</span>
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div className={`h-full transition-all ${pctColor(p5)}`} style={{ width: `${Math.max(0, Math.min(100, p5 ?? 0))}%` }} />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-muted-foreground">Límite 7d</span>
                      <span className="font-mono font-medium">
                        {p7 !== null ? `${Math.round(p7)}%` : "—"}
                        {slot.remainingCreditsSecondary !== null && slot.capacityCreditsSecondary !== null
                          ? ` (${Math.round(slot.remainingCreditsSecondary)}/${Math.round(slot.capacityCreditsSecondary)})`
                          : ""}
                        <span className="ml-1.5 text-muted-foreground">· {formatReset(slot.resetAtSecondary)}</span>
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div className={`h-full transition-all ${pctColor(p7)}`} style={{ width: `${Math.max(0, Math.min(100, p7 ?? 0))}%` }} />
                    </div>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleOpenSetup(slot)}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border bg-background px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
                >
                  <Settings2 className="h-3.5 w-3.5" />
                  Configurar Conector
                </button>
                {(slot.oauthConnected || slot.subscribed) && (
                  <button
                    type="button"
                    onClick={() => void handleDisconnect(slot.slotKey)}
                    className="inline-flex items-center justify-center rounded-lg border border-rose-500/30 px-2 py-1.5 text-xs text-rose-500 hover:bg-rose-500/10"
                    title="Desconectar este Dot"
                  >
                    <Unplug className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Connector Setup Drawer/Panel (when user clicks "Configurar Conector") */}
      {activeSetupSlot && overview && (
        <div className="rounded-xl border border-primary/40 bg-card p-4 shadow-sm">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <PlugZap className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-semibold">
                Conector MCP para Dot #{activeSetupSlot.slotKey} ({activeSetupSlot.email})
              </h2>
            </div>
            <button
              type="button"
              onClick={() => setSetupSlotKey(null)}
              className="rounded-md p-1 hover:bg-muted"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <CopyField label="1. MCP URL (pegar en chatgpt.com/plugins)" value={activeSetupSlot.mcpUrl} />
            <CopyField label="2. Client ID (OAuth predefined, sin secret, auth=none)" value={activeSetupSlot.clientId} />
            <CopyField label="3. Authorization URL" value={activeSetupSlot.authorizeUrl} />
            <CopyField label="4. Token URL" value={activeSetupSlot.tokenUrl} />
            <CopyField label="5. Scopes" value={activeSetupSlot.scopes} />
            <CopyField label="6. Owner Key (pegar en la pantalla de consentimiento)" value={overview.config.ownerKey} />
          </div>

          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-muted-foreground">
                OAuth Callback / Redirect URI (opcional: se auto-captura al conectar, o pégalo aquí)
              </div>
              <div className="flex gap-1.5">
                <input
                  type="url"
                  value={redirectUriDraft}
                  onChange={(e) => setRedirectUriDraft(e.target.value)}
                  placeholder="https://chatgpt.com/connector_platform_oauth_redirect"
                  className="flex-1 rounded-md border bg-background px-2.5 py-1.5 font-mono text-xs outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleSaveSlot(activeSetupSlot.slotKey)}
                  className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                >
                  Guardar
                </button>
              </div>
            </div>

            <CopyField
              label="7. Prompt de suscripción (pégalo en el chat de este Dot tras conectar el plugin)"
              value={activeSetupSlot.subscribePrompt}
              mono={false}
            />
          </div>
        </div>
      )}

      {/* Unified Single-Tab Chat & Parallel Dispatch */}
      <div className="flex flex-col rounded-xl border bg-card shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs font-medium text-muted-foreground">Enviar a:</span>
            <button
              type="button"
              onClick={() => setTarget("auto")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                target === "auto" ? "bg-primary text-primary-foreground" : "border hover:bg-muted"
              }`}
            >
              Auto (Mejor cuota)
            </button>
            {(overview?.slots ?? []).map((s) => (
              <button
                key={s.slotKey}
                type="button"
                onClick={() => setTarget(s.slotKey)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  target === s.slotKey ? "bg-primary text-primary-foreground" : "border hover:bg-muted"
                }`}
              >
                Dot #{s.slotKey} {s.subscribed ? "●" : "○"}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setTarget("all")}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                target === "all" ? "bg-primary text-primary-foreground" : "border hover:bg-muted"
              }`}
            >
              Todos en paralelo
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleClear()}
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Limpiar
          </button>
        </div>

        {/* Messages Feed */}
        <div className="flex max-h-[460px] min-h-[260px] flex-col gap-3 overflow-y-auto p-4">
          {messages.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 py-12 text-center text-muted-foreground">
              <Sparkles className="h-6 w-6 opacity-40" />
              <p className="text-sm font-medium text-foreground">Tu sala unificada de 3 Dots</p>
              <p className="max-w-md text-xs">
                1) Pega tu URL pública HTTPS (Cloudflare Tunnel o ngrok) arriba · 2) Conecta cada Dot desde su tarjeta · 3) Escribe aquí y `codex-lb` balanceará automáticamente por cuota disponible.
              </p>
            </div>
          ) : (
            messages.map((m) => (
              <div key={m.request_id} className="space-y-2 rounded-lg border bg-background/60 p-3">
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-primary/15 px-1.5 py-0.5 font-semibold text-primary">
                      Dot #{m.slot_key}
                    </span>
                    <span className="font-medium text-foreground">{m.account_email}</span>
                    {m.direction === "push" && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-500">Push proactivo</span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono uppercase">{m.status}</span>
                    {(m.status === "pending" || m.status === "in_progress") && (
                      <button
                        type="button"
                        onClick={() => void handleCancel(m.request_id)}
                        className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-muted"
                      >
                        Cancelar
                      </button>
                    )}
                  </div>
                </div>

                {m.prompt_text && (
                  <div className="rounded-md bg-muted/50 px-3 py-2 text-xs whitespace-pre-wrap">
                    <span className="mr-1.5 font-semibold text-muted-foreground">Tú:</span>
                    {m.prompt_text}
                  </div>
                )}

                {m.progress.length > 0 && (
                  <div className="space-y-1 border-l-2 border-amber-500/40 pl-2.5 text-[11px] text-muted-foreground">
                    {m.progress.map((p, idx) => (
                      <div key={p.idempotency_key || idx}>• {p.text}</div>
                    ))}
                  </div>
                )}

                {m.reply_text && (
                  <div className="text-sm leading-relaxed whitespace-pre-wrap">{m.reply_text}</div>
                )}

                {m.error_message && (
                  <div className="rounded-md bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-500">
                    {m.error_message}
                  </div>
                )}

                {(m.status === "pending" || m.status === "in_progress") && !m.reply_text && (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Esperando respuesta del Dot #{m.slot_key}...
                  </div>
                )}
              </div>
            ))
          )}
          <div ref={chatEndRef} />
        </div>

        {/* Input Bar */}
        <form onSubmit={handleSend} className="flex items-center gap-2 border-t p-3">
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              target === "auto"
                ? "Escribe una tarea (Auto elige el Dot con más cuota libre)..."
                : target === "all"
                  ? "Escribe una tarea para enviar en paralelo a los 3 Dots..."
                  : `Escribe una tarea para Dot #${target}...`
            }
            className="flex-1 rounded-lg border bg-background px-3 py-2 text-sm outline-none focus:border-primary"
          />
          <button
            type="submit"
            disabled={sending || !prompt.trim()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Enviar
          </button>
        </form>
      </div>
    </div>
  );
}
