"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface LayoutPanelTopIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface LayoutPanelTopIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const LayoutPanelTopIcon = forwardRef<LayoutPanelTopIconHandle, LayoutPanelTopIconProps>(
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
          <rect
            height="7"
            rx="1"
            style={{ animation: animating ? "ls-icon-panel-up 400ms ease-in-out" : undefined }}
            width="18"
            x="3"
            y="3"
          />
          <rect
            height="7"
            rx="1"
            style={{ animation: animating ? "ls-icon-panel-left 400ms ease-in-out 150ms" : undefined }}
            width="7"
            x="3"
            y="14"
          />
          <rect
            height="7"
            rx="1"
            style={{ animation: animating ? "ls-icon-panel-right 400ms ease-in-out 150ms" : undefined }}
            width="7"
            x="14"
            y="14"
          />
        </svg>
      </div>
    );
  }
);

LayoutPanelTopIcon.displayName = "LayoutPanelTopIcon";

export { LayoutPanelTopIcon };
