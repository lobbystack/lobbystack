import { Check, Minus } from "lucide-react";

import { cn } from "@/lib/utils";

// The pieces the business dashboard's Getting started and the partner
// console's setup guide share, so both read as the same kind of list.

/** How many steps are done, as a ring that fills clockwise. */
export function ProgressRing({ completed, total }: { completed: number; total: number }) {
  const circumference = 2 * Math.PI * 7;
  const offset = circumference * (1 - (total ? Math.min(completed / total, 1) : 0));
  return <svg aria-hidden="true" className="size-5 shrink-0 -rotate-90" viewBox="0 0 20 20"><circle className="stroke-border" cx="10" cy="10" fill="none" r="7" strokeWidth="1.75" /><circle className="stroke-foreground transition-[stroke-dashoffset] duration-300" cx="10" cy="10" fill="none" r="7" strokeDasharray={circumference} strokeDashoffset={offset} strokeLinecap="round" strokeWidth="1.75" /></svg>;
}

/** A step's mark: a check once it's complete, a dash when skipped, a dashed circle while it waits. Pass the surface's background when it isn't the page's. */
export function StepMarker({ className, completed, skipped = false }: { className?: string; completed: boolean; skipped?: boolean }) {
  if (completed && !skipped) return <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground"><Check aria-hidden="true" className="size-5" /></span>;
  if (skipped) return <span className="flex size-6 shrink-0 items-center justify-center text-muted-foreground"><Minus aria-hidden="true" className="size-4" /></span>;
  return <span className={cn("relative flex size-6 shrink-0 items-center justify-center bg-background", className)}><svg aria-hidden="true" className="absolute inset-0 size-6" viewBox="0 0 24 24"><circle className="stroke-foreground" cx="12" cy="12" fill="none" r="10.5" strokeDasharray="6.8 4.2" strokeLinecap="round" strokeWidth="1.5" /></svg></span>;
}
