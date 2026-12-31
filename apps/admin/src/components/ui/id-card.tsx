"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface IdCardIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface IdCardIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const IdCardIcon = forwardRef<IdCardIconHandle, IdCardIconProps>(
  ({ onMouseEnter, onMouseLeave, className, size = 28, ...props }, ref) => {
    const { animating, handleMouseEnter, handleMouseLeave } = useAnimatedIcon(ref, onMouseEnter, onMouseLeave);

    return (
      <div
        className={cn(className)}
        data-ls-icon-animated=""
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        {...props}
      >
        <svg
          fill="none"
          height={size}
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2"
          viewBox="0 0 24 24"
          width={size}
          xmlns="http://www.w3.org/2000/svg"
        >
          <rect height="14" rx="2" width="20" x="2" y="5" />
          <g style={{ animation: animating ? "ls-icon-hop-sm 400ms ease-in-out" : undefined }}>
            <path d="M6.17 15a3 3 0 0 1 5.66 0" />
            <circle cx="9" cy="11" r="2" />
          </g>
          <path d="M16 10h2" style={{ animation: animating ? "ls-icon-nudge-right 300ms ease-out 100ms" : undefined }} />
          <path d="M16 14h2" style={{ animation: animating ? "ls-icon-nudge-right 300ms ease-out 220ms" : undefined }} />
        </svg>
      </div>
    );
  }
);

IdCardIcon.displayName = "IdCardIcon";

export { IdCardIcon };
