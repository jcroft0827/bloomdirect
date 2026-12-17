"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import BloomSpinner from "@/components/BloomSpinner";

export default function RefreshOperations() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <button type="button" disabled={pending} onClick={() => startTransition(() => router.refresh())}
      className="inline-flex w-fit items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-4 py-2 text-sm font-medium text-white transition hover:bg-white/10 disabled:opacity-60">
      {pending ? <BloomSpinner size={20} /> : <RefreshCw className="h-4 w-4" />}
      {pending ? "Refreshing…" : "Refresh"}
    </button>
  );
}
