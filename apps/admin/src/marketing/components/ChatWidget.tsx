"use client"

import { useEffect } from "react"

import { MARKETING_CHAT_WIDGET_KEY, MARKETING_CHAT_WIDGET_LOADER } from "@/marketing/lib/chat-widget"

type IdleWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
  cancelIdleCallback?: (handle: number) => void
}

/**
 * Adds the chat widget once the page has loaded and the browser is idle, so
 * its loader never competes with the page's own content. The loader reads the
 * page's lang attribute for its labels and the chat's language. The widget joins the body and stays
 * there; the marketing pages are full page loads, so it never loads twice.
 */
export function ChatWidget() {
  useEffect(() => {
    const win = window as IdleWindow
    let idleHandle: number | undefined
    let timeoutHandle: number | undefined
    const insert = () => {
      if (document.querySelector("script[data-widget-key]")) return
      const script = document.createElement("script")
      script.src = MARKETING_CHAT_WIDGET_LOADER
      script.async = true
      script.dataset.widgetKey = MARKETING_CHAT_WIDGET_KEY
      document.body.appendChild(script)
    }
    const whenIdle = () => {
      if (win.requestIdleCallback) idleHandle = win.requestIdleCallback(insert, { timeout: 3000 })
      else timeoutHandle = window.setTimeout(insert, 200)
    }
    if (document.readyState === "complete") whenIdle()
    else window.addEventListener("load", whenIdle, { once: true })
    return () => {
      window.removeEventListener("load", whenIdle)
      if (idleHandle !== undefined) win.cancelIdleCallback?.(idleHandle)
      if (timeoutHandle !== undefined) window.clearTimeout(timeoutHandle)
    }
  }, [])
  return null
}
