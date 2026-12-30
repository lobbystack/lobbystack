"use client";

import type { ForwardedRef, MouseEvent } from "react";
import { useCallback, useImperativeHandle, useRef, useState } from "react";

export interface AnimatedIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

export function useAnimatedIcon(
  ref: ForwardedRef<AnimatedIconHandle>,
  onMouseEnter?: (e: MouseEvent<HTMLDivElement>) => void,
  onMouseLeave?: (e: MouseEvent<HTMLDivElement>) => void,
) {
  const [animating, setAnimating] = useState(false);
  const isControlledRef = useRef(false);

  useImperativeHandle(ref, () => {
    isControlledRef.current = true;
    return {
      startAnimation: () => setAnimating(true),
      stopAnimation: () => setAnimating(false),
    };
  });

  const handleMouseEnter = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (isControlledRef.current) {
        onMouseEnter?.(e);
      } else {
        setAnimating(true);
      }
    },
    [onMouseEnter],
  );

  const handleMouseLeave = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (isControlledRef.current) {
        onMouseLeave?.(e);
      } else {
        setAnimating(false);
      }
    },
    [onMouseLeave],
  );

  return { animating, handleMouseEnter, handleMouseLeave };
}
