"use client";

import type { HTMLAttributes } from "react";
import { forwardRef } from "react";

import { cn } from "@/lib/utils";
import { useAnimatedIcon } from "./use-animated-icon";

export interface ProjectorIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

interface ProjectorIconProps extends HTMLAttributes<HTMLDivElement> {
  size?: number;
}

const ProjectorIcon = forwardRef<ProjectorIconHandle, ProjectorIconProps>(
  ({ onMouseEnter, onMouseLeave, className, size = 28, ...props }, ref) => {
    const { animating, handleMouseEnter, handleMouseLeave } = useAnimatedIcon(ref, onMouseEnter, onMouseLeave);
    const rayStyle = { animation: animating ? "ls-icon-hop-sm 800ms ease-in-out" : undefined };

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
          <path d="M5 7 3 5" style={rayStyle} />
          <path d="M9 6V3" style={rayStyle} />
          <path d="m13 7 2-2" style={rayStyle} />
          <g
            style={{
              transformBox: "fill-box",
              transformOrigin: "center",
              animation: animating ? "ls-icon-projector-body 800ms ease-in-out" : undefined,
            }}
          >
            <circle cx="9" cy="13" r="3" />
            <path d="M11.83 12H20a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h2.17" />
            <path d="M16 16h2" />
          </g>
        </svg>
      </div>
    );
  }
);

ProjectorIcon.displayName = "ProjectorIcon";

export { ProjectorIcon };
