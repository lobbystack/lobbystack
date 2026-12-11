/**
 * Page translation (Chrome's, for one) moves the page's text nodes into <font>
 * elements. When React later removes such a node, or inserts before it, the
 * node's parent is no longer the one React knows, the DOM call throws
 * NotFoundError and the page falls to the error screen. This skips a removal of
 * such a node, and inserts before the <font> that now holds it, so the new node
 * still lands where React meant; it warns once either way. It's the workaround from React issue 11538:
 * https://github.com/facebook/react/issues/11538#issuecomment-417504600
 *
 * Components still keep text in elements of their own; this is the backstop.
 */

const installed = Symbol.for("lobbystack.domTranslationGuard");

type GuardedPrototype = typeof Node.prototype & { [installed]?: true };

export function installDomTranslationGuard(): void {
  if (typeof Node !== "function" || !Node.prototype) return;
  const prototype = Node.prototype as GuardedPrototype;
  if (prototype[installed]) return;
  prototype[installed] = true;

  let warned = false;
  const warnOnce = (operation: string, node: Node, parent: Node) => {
    if (warned) return;
    warned = true;
    console.warn(`Skipped ${operation}: the node has a different parent, probably after the page was translated.`, node, parent);
  };

  const removeChild = prototype.removeChild;
  prototype.removeChild = function guardedRemoveChild<T extends Node>(this: Node, child: T): T {
    if (child.parentNode !== this) {
      warnOnce("removeChild", child, this);
      return child;
    }
    return removeChild.call(this, child) as T;
  };

  const insertBefore = prototype.insertBefore;
  prototype.insertBefore = function guardedInsertBefore<T extends Node>(this: Node, node: T, child: Node | null): T {
    if (child && child.parentNode !== this) {
      warnOnce("insertBefore", child, this);
      // The moved node's ancestor that is still one of ours stands where the node did.
      let standIn: Node | null = child.parentNode;
      while (standIn && standIn.parentNode !== this) standIn = standIn.parentNode;
      if (!standIn) return node;
      return insertBefore.call(this, node, standIn) as T;
    }
    return insertBefore.call(this, node, child) as T;
  };
}
