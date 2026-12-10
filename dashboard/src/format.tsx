import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";

const rupeeFormatter = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

export function formatRupees(amount: number): string {
  return `₹${rupeeFormatter.format(amount)}`;
}

const dateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

export function formatDateTime(isoText: string | null | undefined): string {
  return isoText ? dateTimeFormatter.format(new Date(isoText)) : "—";
}

const timeFormatter = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit", hour12: true });

export function formatTime(isoText: string): string {
  return timeFormatter.format(new Date(isoText));
}

const dateFormatter = new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });

export function formatDate(dateText: string | null | undefined): string {
  return dateText ? dateFormatter.format(new Date(`${dateText}T00:00:00Z`)) : "—";
}

export function relativeTime(isoText: string | null | undefined): string {
  if (!isoText) return "";
  const minutes = Math.round((Date.now() - new Date(isoText).getTime()) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

export function humanize(value: string): string {
  return value.replaceAll("_", " ");
}

const urlPattern = /(https?:\/\/[^\s]+)/g;

/** Renders WhatsApp-style *bold* and _italic_ plus clickable links, without using innerHTML. */
export function WhatsAppText({ text }: { text: string }): ReactNode {
  const lines = text.split("\n");
  return lines.map((line, lineIndex) => (
    <span key={lineIndex}>
      {line.split(urlPattern).map((part, partIndex) => {
        if (/^https?:\/\/\S+$/.test(part)) {
          return (
            <a key={partIndex} href={part} target="_blank" rel="noreferrer">
              {part}
            </a>
          );
        }
        return part.split(/(\*[^*\n]+\*|_[^_\n]+_)/g).map((segment, segmentIndex) => {
          if (/^\*[^*]+\*$/.test(segment)) return <strong key={`${partIndex}-${segmentIndex}`}>{segment.slice(1, -1)}</strong>;
          if (/^_[^_]+_$/.test(segment)) return <em key={`${partIndex}-${segmentIndex}`}>{segment.slice(1, -1)}</em>;
          return <span key={`${partIndex}-${segmentIndex}`}>{segment}</span>;
        });
      })}
      {lineIndex < lines.length - 1 && <br />}
    </span>
  ));
}

/** Calls `load` now and then every `intervalMilliseconds`, and stops when the component unmounts. */
export function usePolling<DataType>(load: () => Promise<DataType>, intervalMilliseconds: number, dependencies: unknown[]): {
  data: DataType | null;
  error: string | null;
  reload: () => Promise<void>;
} {
  const [data, setData] = useState<DataType | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = async () => {
    try {
      setData(await loadRef.current());
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const result = await loadRef.current();
        if (!cancelled) {
          setData(result);
          setError(null);
        }
      } catch (caught) {
        if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
      }
    };
    setData(null);
    void run();
    const timer = window.setInterval(run, intervalMilliseconds);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, dependencies);

  return { data, error, reload };
}
