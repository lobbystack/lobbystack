"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface AppWindowIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface AppWindowIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const AppWindowIcon = forwardRef<AppWindowIconHandle, AppWindowIconProps>(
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
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <g
            style={{
              transform: animating ? "translateY(-1.5px)" : "translateY(0)",
              transition: "transform 250ms ease-out",
            }}
          >
            <path d="M10 4v4" />
            <path d="M2 8h20" />
            <path d="M6 4v4" />
          </g>
        </svg>
      </div>
    );
  }
);

AppWindowIcon.displayName = "AppWindowIcon";

export { AppWindowIcon };
