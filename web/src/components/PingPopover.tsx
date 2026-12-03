// Ping window for one peer. A non-modal popover anchored to the row's button,
// like ConfirmDialog (Kumo Dialog lets Tab leave the Shadow DOM). It sends the
// single-ping action PING_COUNT times, one second apart, and lists each reply.
// A click elsewhere on the page does not close it, so a stray click cannot end
// a run and lose its results; Close, Esc, or another row's Ping does.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Popover } from "@cloudflare/kumo/components/popover";
import { useApp } from "../app/context";
import { ApiError, api } from "../core/api";
import type { PeerInfo, PingResult } from "../core/types";

const PING_COUNT = 10;
const PING_GAP_MS = 1000;
// Number, latency (right-aligned so the digits line up), path.
const ROW = "grid grid-cols-[1.25rem_3.5rem_1fr] items-baseline gap-3";

export interface PingTarget {
  peer: PeerInfo;
  anchor: HTMLElement;
}

interface PingPopoverProps {
  target: PingTarget | null;
  onClose: () => void;
  renderPath: (path: PeerInfo["path"], relay: string) => ReactNode;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export function PingPopover({ target, onClose, renderPath }: PingPopoverProps) {
  const { overlays, t, tError } = useApp();
  // One entry per ping sent: a reply, or null when it timed out.
  const [replies, setReplies] = useState<(PingResult | null)[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const stopRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!target) return;
    const { ip } = target.peer;
    const ctrl = new AbortController();
    stopRef.current = ctrl;
    setReplies([]);
    setError(null);
    setRunning(true);
    void (async () => {
      for (let i = 0; i < PING_COUNT && !ctrl.signal.aborted; i++) {
        if (i > 0) await pause(PING_GAP_MS, ctrl.signal);
        if (ctrl.signal.aborted) break;
        try {
          const result = await api.ping(ip, ctrl.signal);
          if (!ctrl.signal.aborted) setReplies((prev) => [...prev, result]);
        } catch (err) {
          if (ctrl.signal.aborted) break;
          // A lost ping is a result; anything else (daemon down, peer gone) ends the run.
          if (err instanceof ApiError && err.code === "timeout") {
            setReplies((prev) => [...prev, null]);
            continue;
          }
          setError(tError(err));
          break;
        }
      }
      if (stopRef.current === ctrl) setRunning(false);
    })();
    return () => ctrl.abort();
  }, [target, round, tError]);

  const received = replies.filter((r): r is PingResult => r !== null).map((r) => r.latency_ms);
  const stats = received.length > 0 && t("devices.pingStats", {
    min: Math.min(...received),
    avg: Math.round(received.reduce((sum, ms) => sum + ms, 0) / received.length),
    max: Math.max(...received),
  });

  return (
    <Popover.Root
      modal={false}
      open={target !== null}
      onOpenChange={(open, { reason }) => {
        if (!open && reason !== "outside-press" && reason !== "focus-out") onClose();
      }}
    >
      <Popover.Content
        anchor={target?.anchor}
        container={overlays}
        positionMethod="fixed"
        // Beside the button, so the window never covers another row's Ping button.
        side="left"
        align="start"
        className="z-50 w-72 max-w-[calc(100vw-2rem)] p-4"
      >
        {target && (
          <div className="grid gap-3 text-pretty">
            <div className="grid gap-0.5">
              <Popover.Title className="truncate text-sm font-semibold text-kumo-strong">
                {t("devices.ping")} <span data-raw-value="true">{target.peer.name}</span>
              </Popover.Title>
              <span data-raw-value="true" className="text-xs text-kumo-subtle tabular-nums">
                {target.peer.ip}
              </span>
            </div>
            <ol className="grid gap-1 text-xs tabular-nums">
              {replies.map((reply, i) => (
                <li key={i} className={ROW}>
                  <span className="text-kumo-subtle">{i + 1}</span>
                  {reply ? (
                    <>
                      <span className="text-right text-kumo-strong">{t("common.latency", { ms: reply.latency_ms })}</span>
                      <span className="truncate text-kumo-subtle">{renderPath(reply.path, reply.relay)}</span>
                    </>
                  ) : (
                    <span className="text-right text-kumo-danger">{t("devices.pingLost")}</span>
                  )}
                </li>
              ))}
              {running && (
                <li className={`${ROW} text-kumo-subtle`}>
                  <span>{replies.length + 1}</span>
                  <span className="text-right">…</span>
                </li>
              )}
            </ol>
            {error && (
              <p role="alert" className="text-xs text-kumo-danger">
                {error}
              </p>
            )}
            <div aria-live="polite" className="grid gap-0.5 border-t border-kumo-line pt-2 text-xs text-kumo-subtle tabular-nums">
              <span>{t("devices.pingReceived", { received: received.length, sent: replies.length })}</span>
              {stats && <span>{stats}</span>}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              {running ? (
                <Button size="sm" variant="secondary" onClick={() => stopRef.current?.abort()}>
                  {t("devices.pingStop")}
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => setRound((n) => n + 1)}>
                  {t("devices.pingAgain")}
                </Button>
              )}
              <Popover.Close
                render={(props) => (
                  <Button {...props} size="sm" variant="secondary">
                    {t("common.close")}
                  </Button>
                )}
              />
            </div>
          </div>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
