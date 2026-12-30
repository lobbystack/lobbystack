"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface PhoneAnimatedIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface PhoneAnimatedIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const PhoneAnimatedIcon = forwardRef<PhoneAnimatedIconHandle, PhoneAnimatedIconProps>(
  ({ onMouseEnter, onMouseLeave, className, size = 28, ...props }, ref) => {
    const { animating, handleMouseEnter, handleMouseLeave } = useAnimatedIcon(ref, onMouseEnter, onMouseLeave);
    const waveStyle = (delayMs: number) => ({
      strokeDasharray: 1,
      strokeDashoffset: 1,
      opacity: 0,
      animation: animating ? `ls-icon-ring-wave 650ms ease-in-out ${delayMs}ms` : undefined,
    });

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
          <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.8 19.8 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.89.33 1.76.61 2.6a2 2 0 0 1-.45 2.11L8 9.91a16 16 0 0 0 6.09 6.09l1.48-1.27a2 2 0 0 1 2.11-.45c.84.28 1.71.49 2.6.61A2 2 0 0 1 22 16.92z" />
          <path d="M15.5 4.5a5 5 0 0 1 4 4" pathLength={1} style={waveStyle(0)} />
          <path d="M15.5 1.5a8 8 0 0 1 7 7" pathLength={1} style={waveStyle(80)} />
        </svg>
      </div>
    );
  },
);

PhoneAnimatedIcon.displayName = "PhoneAnimatedIcon";

export { PhoneAnimatedIcon };
