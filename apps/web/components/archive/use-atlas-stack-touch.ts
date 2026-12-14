"use client";

import { useEffect, useRef, type MutableRefObject, type RefObject } from "react";

// Touch behaviour of a Set Atlas stack (a vertically scrolling rail of
// overlapping `.artist-card`s). Shared by the artist page's Set Atlas and the
// new-sets inbox, so both stacks move the same way:
// - scrolling the rail latches the card that has reached the top of the stack;
// - a touch that moves more than a few pixels is not a tap;
// - a tap outside the rail, or a page scroll, leaves the stack.

export const isHoverCapablePointer = () =>
  typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

export const ATLAS_CARD_ID_ATTRIBUTE = "data-atlas-set-id";

// The card currently at the top of the rail's visible stack.
export function computeAtlasTopCardId(rail: HTMLElement): string | null {
  const style = getComputedStyle(rail);
  const cardHeight = parseFloat(style.getPropertyValue("--artist-card-height")) || 160;
  const cardOverlap = parseFloat(style.getPropertyValue("--artist-card-overlap")) || 84;
  const cardStep = cardHeight - cardOverlap;
  // Advance a quarter card-height early so the incoming card is fully visible
  // at the top of the stack before it scrolls out of view.
  const buffer = cardHeight * 0.25;
  const index = Math.floor((rail.scrollTop + buffer) / cardStep);
  const cards = rail.querySelectorAll<HTMLElement>(`[${ATLAS_CARD_ID_ATTRIBUTE}]`);
  return cards[index]?.dataset.atlasSetId ?? cards[0]?.dataset.atlasSetId ?? null;
}

type AtlasStackTouchOptions = {
  railRef: RefObject<HTMLElement | null>;
  // True while the person is working the stack (scrolled or tapped into it).
  engagedRef: MutableRefObject<boolean>;
  // The card a touch started on, cleared once the finger moves; a click only
  // counts as a tap when it still matches.
  pendingTapIdRef: MutableRefObject<string | null>;
  // Called with the top card on every rail scroll, and once on mount
  // (`initial` true).
  onLatch: (cardId: string | null, initial: boolean) => void;
  // Called when the person leaves an engaged stack.
  onExit: () => void;
};

export function useAtlasStackTouch({ railRef, engagedRef, pendingTapIdRef, onLatch, onExit }: AtlasStackTouchOptions) {
  const onLatchRef = useRef(onLatch);
  const onExitRef = useRef(onExit);
  onLatchRef.current = onLatch;
  onExitRef.current = onExit;

  useEffect(() => {
    if (typeof window === "undefined" || isHoverCapablePointer()) {
      return;
    }

    const rail = railRef.current;
    if (!rail) {
      return;
    }

    const exitStack = () => {
      if (!engagedRef.current) {
        return;
      }
      engagedRef.current = false;
      onExitRef.current();
    };

    const handleRailScroll = () => {
      engagedRef.current = true;
      pendingTapIdRef.current = null;
      onLatchRef.current(computeAtlasTopCardId(rail), false);
    };

    // Both listeners are native so they share the same event phase: the
    // pending tap is set and clearable before React's root delegation runs.
    let touchMoveStartY = 0;
    const handleRailTouchStart = (event: TouchEvent) => {
      touchMoveStartY = event.touches[0]?.clientY ?? 0;
      const card = (event.target as HTMLElement).closest<HTMLElement>(`[${ATLAS_CARD_ID_ATTRIBUTE}]`);
      pendingTapIdRef.current = card?.dataset.atlasSetId ?? null;
    };
    const handleRailTouchMove = (event: TouchEvent) => {
      if (Math.abs((event.touches[0]?.clientY ?? 0) - touchMoveStartY) > 6) {
        pendingTapIdRef.current = null;
      }
    };

    const handleOutsideClick = (event: Event) => {
      if (rail.contains(event.target as Node)) {
        return;
      }
      exitStack();
    };

    const handlePageScroll = () => exitStack();

    onLatchRef.current(computeAtlasTopCardId(rail), true);

    rail.addEventListener("scroll", handleRailScroll, { passive: true });
    rail.addEventListener("touchstart", handleRailTouchStart, { passive: true });
    rail.addEventListener("touchmove", handleRailTouchMove, { passive: true });
    document.addEventListener("click", handleOutsideClick);
    window.addEventListener("scroll", handlePageScroll, { passive: true });

    return () => {
      rail.removeEventListener("scroll", handleRailScroll);
      rail.removeEventListener("touchstart", handleRailTouchStart);
      rail.removeEventListener("touchmove", handleRailTouchMove);
      document.removeEventListener("click", handleOutsideClick);
      window.removeEventListener("scroll", handlePageScroll);
    };
  }, [engagedRef, pendingTapIdRef, railRef]);
}
