"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface ChartColumnIncreasingIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface ChartColumnIncreasingIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const ChartColumnIncreasingIcon = forwardRef<ChartColumnIncreasingIconHandle, ChartColumnIncreasingIconProps>(
  ({ onMouseEnter, onMouseLeave, className, size = 28, ...props }, ref) => {
    const { animating, handleMouseEnter, handleMouseLeave } = useAnimatedIcon(ref, onMouseEnter, onMouseLeave);
    const barStyle = (index: number) => ({
      strokeDasharray: 1,
      strokeDashoffset: 0,
      animation: animating ? `ls-icon-bar-draw 600ms ease-in-out ${index * 100}ms` : undefined,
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
          <path d="M13 17V9" pathLength={1} style={barStyle(1)} />
          <path d="M18 17V5" pathLength={1} style={barStyle(2)} />
          <path d="M3 3v16a2 2 0 0 0 2 2h16" />
          <path d="M8 17v-3" pathLength={1} style={barStyle(0)} />
        </svg>
      </div>
    );
  }
);

ChartColumnIncreasingIcon.displayName = "ChartColumnIncreasingIcon";

export { ChartColumnIncreasingIcon };
