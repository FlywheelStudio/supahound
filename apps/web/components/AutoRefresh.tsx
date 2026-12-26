"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

// Reloads the page's server data while something is still starting, and only while the tab is
// visible. It gives up after 15 minutes: by then a status says what is wrong.
const EVERY_MS = 5_000;
const STOP_MS = 15 * 60_000;

export function AutoRefresh() {
  const router = useRouter();
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started > STOP_MS) clearInterval(timer);
      else if (document.visibilityState === "visible") router.refresh();
    }, EVERY_MS);
    return () => clearInterval(timer);
  }, [router]);
  return <p className="mb-6 text-sm text-slate-500">This page updates by itself.</p>;
}
