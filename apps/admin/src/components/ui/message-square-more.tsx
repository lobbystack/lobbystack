"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface MessageSquareMoreIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface MessageSquareMoreIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const MessageSquareMoreIcon = forwardRef<MessageSquareMoreIconHandle, MessageSquareMoreIconProps>(
  ({ onMouseEnter, onMouseLeave, className, size = 28, ...props }, ref) => {
    const { animating, handleMouseEnter, handleMouseLeave } = useAnimatedIcon(ref, onMouseEnter, onMouseLeave);
    const dotStyle = (index: number) => ({
      animation: animating ? `ls-icon-typing-dot 1500ms ease-in-out ${index * 150}ms` : undefined,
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
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path d="M8 10h.01" style={dotStyle(0)} />
          <path d="M12 10h.01" style={dotStyle(1)} />
          <path d="M16 10h.01" style={dotStyle(2)} />
        </svg>
      </div>
    );
  }
);

MessageSquareMoreIcon.displayName = "MessageSquareMoreIcon";

export { MessageSquareMoreIcon };
