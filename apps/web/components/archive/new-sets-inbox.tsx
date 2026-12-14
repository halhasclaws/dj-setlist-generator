"use client";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  formatNewSetMeta,
  formatWeekLabel,
  type NewSetArtistStack,
  type NewSetItem,
  type NewSetsFeed,
} from "@/lib/archive/new-sets";

import atlasStyles from "./archive-artist-explorer.module.css";
import styles from "./new-sets-inbox.module.css";
import {
  ATLAS_CARD_ID_ATTRIBUTE,
  isHoverCapablePointer,
  useAtlasStackTouch,
} from "./use-atlas-stack-touch";

// How far (px) a card has to be dragged right before letting go marks it read
// and sends it to the back of the stack.
const SWIPE_DISTANCE = 84;
// Matches the atlas card's `transition: transform 0.2s ease`.
const LEAVE_MS = 200;
const EASE = "transform 0.2s ease, opacity 0.2s ease";
// The artist page's Set Atlas sizes: a 160px card, and 76px of scrolling
// moves the stack on by one card.
const CARD_HEIGHT = 160;
const SCROLL_STEP = 76;
// The 3D stack: each card behind the front one shows a 7px edge above it and
// is 10px narrower on each side; two cards show behind the front one.
const PEEK = 7;
const INSET = 10;
const DEPTH = 2;
// 2px of room under the front card so the rail never clips its bottom border.
const STAGE_HEIGHT = CARD_HEIGHT + PEEK * DEPTH + 2;

type SaveRead = (setIds: string[], read: boolean) => Promise<boolean>;

// How long the rail has to be still before a finished move counts.
const SETTLE_MS = 140;

const putReads = async (setIds: string[], read: boolean) => {
  try {
    const response = await fetch("/api/archive/set-reads", {
      body: JSON.stringify({ read, setIds }),
      cache: "no-store",
      headers: { "content-type": "application/json" },
      method: "PUT",
    });
    return response.ok;
  } catch {
    return false;
  }
};

const joinClasses = (...names: Array<string | false | null | undefined>) =>
  names.filter(Boolean).join(" ");

function CardArt({ item }: { item: NewSetItem }) {
  const [imageFailed, setImageFailed] = useState(false);
  return item.thumbnailUrl && !imageFailed ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      alt={item.title}
      draggable={false}
      loading="lazy"
      onError={() => setImageFailed(true)}
      src={item.thumbnailUrl}
    />
  ) : (
    <div aria-hidden="true" className="set-card-fallback" />
  );
}

// One artist's new sets as a 3D stack. Swipe the stack up or pull it down to
// move through it: the front card slides away that way, the next one comes
// forward, and the card that left goes to the back, so the stack never runs
// out in either direction. Tap the front card to open the set, swipe it right
// to mark it read (it also goes to the back).
//
// The rail is a native scroller with three snap points: it rests in the
// middle (one step down), and scrolling a step either way moves the front
// card off. Once the rail settles at either end, the order rotates and the
// rail goes back to the middle without anything moving on screen.
function ArtistStack({
  readIds,
  saveRead,
  stack,
}: {
  readIds: ReadonlySet<string>;
  saveRead: SaveRead;
  stack: NewSetArtistStack;
}) {
  const router = useRouter();
  const [order, setOrder] = useState(() => stack.sets.map((item) => item.id));
  const railRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const orderRef = useRef(order);
  orderRef.current = order;
  const engagedRef = useRef(false);
  const pendingTapIdRef = useRef<string | null>(null);
  const pressRef = useRef<{
    id: string;
    pointerId: number;
    x: number;
    y: number;
    horizontal: boolean | null;
  } | null>(null);
  const dragRef = useRef<{ id: string; x: number } | null>(null);
  const leavingIdRef = useRef<string | null>(null);
  const easeUntilRef = useRef(0);
  const movedRef = useRef(false);
  const frameRef = useRef(0);
  const settleRef = useRef(0);
  const touchingRef = useRef(false);

  const byId = useMemo(
    () => new Map(stack.sets.map((item) => [item.id, item])),
    [stack.sets],
  );
  const cards = order.map((id) => byId.get(id)!);
  const unreadIds = stack.sets
    .filter((item) => !readIds.has(item.id))
    .map((item) => item.id);
  const unread = unreadIds.length;

  // Places every card from the rail's scroll offset from its resting middle,
  // p in [-1, 1]: p > 0 the stack is being swiped up, p < 0 pulled down. The
  // front card moves with the finger and fades; card i behind it sits at
  // depth i - |p|, so it comes forward as the front one leaves.
  const layout = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    // A one-card stack can't scroll (its rail stays at 0), so it is always at rest.
    const p =
      orderRef.current.length > 1
        ? Math.max(
            -1,
            Math.min(1, (rail.scrollTop - SCROLL_STEP) / SCROLL_STEP),
          )
        : 0;
    const ease = Date.now() < easeUntilRef.current;
    orderRef.current.forEach((id, index) => {
      const card = cardRefs.current.get(id);
      if (!card) return;
      const width = card.offsetWidth || 340;
      let x = 0;
      let y = 0;
      let scale = 1;
      let opacity = 1;
      let z = 1000 - index * 10;
      if (index === 0) {
        y = -p * CARD_HEIGHT;
        opacity = 1 - Math.abs(p);
      } else {
        const d = index - Math.abs(p);
        const depth = Math.min(d, DEPTH);
        y = -depth * PEEK;
        scale = 1 - (depth * 2 * INSET) / width;
        opacity = d > DEPTH ? Math.max(0, DEPTH + 1 - d) : 1;
        z = 1000 - Math.round(d * 10);
      }
      const drag = dragRef.current;
      if (leavingIdRef.current === id) {
        x = width * 1.15;
      } else if (drag?.id === id) {
        x = drag.x;
      }
      card.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
      card.style.opacity = String(opacity);
      // The leaving card stays on top until it's gone.
      card.style.zIndex = String(index === 0 ? 1001 : z);
      card.style.pointerEvents = index === 0 ? "auto" : "none";
      card.style.transition =
        leavingIdRef.current === id || ease ? EASE : "none";
      card.tabIndex = index === 0 ? 0 : -1;
      card.setAttribute("aria-hidden", index === 0 ? "false" : "true");
    });
  }, []);

  const scheduleLayout = useCallback(() => {
    window.cancelAnimationFrame(frameRef.current);
    frameRef.current = window.requestAnimationFrame(layout);
  }, [layout]);

  // Every order change (a card moved on, or swiped right) leaves the rail at
  // rest in the middle, so the new front card shows in place.
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (rail && orderRef.current.length > 1 && rail.scrollTop !== SCROLL_STEP) {
      rail.scrollTop = SCROLL_STEP;
    }
    layout();
  }, [layout, order]);

  // When the rail comes to rest: at either end, the front card has gone, so
  // send it to the back; part-way, return to the middle (in case snapping
  // left it there).
  const settle = useCallback(() => {
    const rail = railRef.current;
    if (
      !rail ||
      touchingRef.current ||
      leavingIdRef.current ||
      orderRef.current.length < 2
    )
      return;
    const p = (rail.scrollTop - SCROLL_STEP) / SCROLL_STEP;
    if (Math.abs(p) >= 0.97) {
      setOrder((current) => [...current.slice(1), current[0]]);
    } else if (Math.abs(p) > 0.02) {
      const target =
        Math.abs(p) >= 0.5 ? (p > 0 ? 2 * SCROLL_STEP : 0) : SCROLL_STEP;
      rail.scrollTo({ behavior: "smooth", top: target });
    }
  }, []);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const onScroll = () => {
      scheduleLayout();
      window.clearTimeout(settleRef.current);
      settleRef.current = window.setTimeout(settle, SETTLE_MS);
    };
    const onTouchStart = () => {
      touchingRef.current = true;
      window.clearTimeout(settleRef.current);
    };
    const onTouchEnd = () => {
      touchingRef.current = false;
      window.clearTimeout(settleRef.current);
      settleRef.current = window.setTimeout(settle, SETTLE_MS);
    };
    rail.scrollTop = orderRef.current.length > 1 ? SCROLL_STEP : 0;
    layout();
    rail.addEventListener("scroll", onScroll, { passive: true });
    rail.addEventListener("touchstart", onTouchStart, { passive: true });
    rail.addEventListener("touchend", onTouchEnd, { passive: true });
    rail.addEventListener("touchcancel", onTouchEnd, { passive: true });
    window.addEventListener("resize", scheduleLayout);
    return () => {
      rail.removeEventListener("scroll", onScroll);
      rail.removeEventListener("touchstart", onTouchStart);
      rail.removeEventListener("touchend", onTouchEnd);
      rail.removeEventListener("touchcancel", onTouchEnd);
      window.removeEventListener("resize", scheduleLayout);
      window.cancelAnimationFrame(frameRef.current);
      window.clearTimeout(settleRef.current);
    };
  }, [layout, scheduleLayout, settle]);

  // Leaving the stack (page scroll, tap elsewhere, pointer out) puts a
  // half-moved stack back at rest; the order stays where it is.
  const resetRail = useCallback(() => {
    const rail = railRef.current;
    if (!rail || orderRef.current.length < 2 || rail.scrollTop === SCROLL_STEP)
      return;
    rail.scrollTo({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
      top: SCROLL_STEP,
    });
  }, []);

  // Same touch rules as the artist page's atlas: a moving finger is not a
  // tap, and scrolling the page or tapping elsewhere returns the stack to
  // its first card.
  useAtlasStackTouch({
    engagedRef,
    onExit: resetRail,
    onLatch: () => undefined,
    pendingTapIdRef,
    railRef,
  });

  const sendToBack = useCallback(
    (id: string) => {
      if (!readIds.has(id)) void saveRead([id], true);
      leavingIdRef.current = id;
      layout();
      window.setTimeout(() => {
        leavingIdRef.current = null;
        dragRef.current = null;
        // The cards behind come forward with the same ease.
        easeUntilRef.current = Date.now() + LEAVE_MS + 50;
        setOrder((current) => [
          ...current.filter((cardId) => cardId !== id),
          id,
        ]);
      }, LEAVE_MS);
    },
    [layout, readIds, saveRead],
  );

  const finishPressRef = useRef<() => void>(() => undefined);
  const windowRelease = useRef(() => finishPressRef.current());

  // The release is also caught on the window, so a card never stays stuck
  // mid-swipe when the pointer is let go somewhere else.
  const finishPress = useCallback(() => {
    const press = pressRef.current;
    pressRef.current = null;
    window.removeEventListener("pointerup", windowRelease.current);
    window.removeEventListener("pointercancel", windowRelease.current);
    if (!press?.horizontal) return;
    if ((dragRef.current?.x ?? 0) >= SWIPE_DISTANCE) {
      sendToBack(press.id);
    } else {
      dragRef.current = null;
      easeUntilRef.current = Date.now() + LEAVE_MS + 50;
      layout();
    }
  }, [layout, sendToBack]);
  finishPressRef.current = finishPress;

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>, id: string) => {
    if (
      leavingIdRef.current ||
      (event.pointerType === "mouse" && event.button !== 0)
    )
      return;
    pressRef.current = {
      horizontal: null,
      id,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    movedRef.current = false;
    window.addEventListener("pointerup", windowRelease.current);
    window.addEventListener("pointercancel", windowRelease.current);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const press = pressRef.current;
    if (!press || press.pointerId !== event.pointerId) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    // Any real movement means this press wasn't a tap, so it mustn't open the set.
    if (Math.hypot(dx, dy) > 10) movedRef.current = true;
    if (press.horizontal === null && Math.hypot(dx, dy) > 6) {
      // Only a rightward drag is a swipe; anything else is left to the stack's scroll.
      press.horizontal = dx > 0 && Math.abs(dx) > Math.abs(dy);
      if (press.horizontal) {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // The window listener still catches the release.
        }
      }
    }
    if (press.horizontal) {
      dragRef.current = { id: press.id, x: Math.max(0, dx) };
      layout();
    }
  };

  const openSet = (item: NewSetItem) => router.push(`/sets/${item.slug}`);
  const movable = cards.length > 1;

  return (
    <section
      aria-label={`${stack.artistName} new sets`}
      className={styles.stackBlock}
    >
      <div className={styles.artistRow}>
        <span className={styles.artistName}>{stack.artistName}</span>
        {unread > 0 ? (
          <span className={styles.artistActions}>
            <span className={styles.artistUnread}>{unread} unread</span>
            <button
              aria-label={`Mark all ${stack.artistName} sets read`}
              className={styles.artistMarkAll}
              onClick={() => void saveRead(unreadIds, true)}
              type="button"
            >
              Mark all read
            </button>
          </span>
        ) : null}
      </div>

      <div
        className={styles.rail}
        onPointerLeave={() => {
          if (isHoverCapablePointer() && !pressRef.current) resetRail();
        }}
        ref={railRef}
        style={{ height: STAGE_HEIGHT, overflowY: movable ? "auto" : "hidden" }}
      >
        <div className={styles.stage} style={{ height: STAGE_HEIGHT }}>
          {cards.map((item, index) => {
            const read = readIds.has(item.id);
            return (
              <article
                {...{ [ATLAS_CARD_ID_ATTRIBUTE]: item.id }}
                aria-label={`${item.title}${read ? "" : ", unread"}`}
                className={styles.card}
                key={item.id}
                onClick={() => {
                  if (movedRef.current) {
                    movedRef.current = false;
                    return;
                  }
                  if (!isHoverCapablePointer()) {
                    // Only a tap the finger didn't move counts.
                    if (pendingTapIdRef.current !== item.id) return;
                    pendingTapIdRef.current = null;
                  }
                  openSet(item);
                }}
                onDragStart={(event) => event.preventDefault()}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  openSet(item);
                }}
                onPointerDown={(event) => onPointerDown(event, item.id)}
                onPointerMove={onPointerMove}
                ref={(node) => {
                  if (node) cardRefs.current.set(item.id, node);
                  else cardRefs.current.delete(item.id);
                }}
                role="button"
                style={{
                  height: CARD_HEIGHT,
                  top: PEEK * DEPTH,
                  zIndex: cards.length - index,
                }}
              >
                <CardArt item={item} />
                <div className="artist-detail">
                  <h3>{item.title}</h3>
                  <p>{formatNewSetMeta(item)}</p>
                </div>
                {read ? null : (
                  <span aria-hidden="true" className={styles.dot} />
                )}
              </article>
            );
          })}
        </div>
        {/* Three snap points: pulled down (a card gone), at rest, swiped up (a card gone). */}
        {movable
          ? [0, 1, 2].map((step) => (
              <span
                aria-hidden="true"
                className={styles.snapPoint}
                key={`snap-${step}`}
                style={{ top: step * SCROLL_STEP }}
              />
            ))
          : null}
        <div
          aria-hidden="true"
          style={{ height: movable ? 2 * SCROLL_STEP : 0 }}
        />
      </div>
    </section>
  );
}

export function NewSetsInbox({ feed }: { feed: NewSetsFeed }) {
  const [readIds, setReadIds] = useState<Set<string>>(
    () =>
      new Set(
        feed.weeks.flatMap((week) =>
          week.artists.flatMap((stack) =>
            stack.sets.filter((item) => item.read).map((item) => item.id),
          ),
        ),
      ),
  );
  const [error, setError] = useState<string | null>(null);
  const allIds = useMemo(
    () =>
      feed.weeks.flatMap((week) =>
        week.artists.flatMap((stack) => stack.sets.map((item) => item.id)),
      ),
    [feed],
  );
  const unreadIds = allIds.filter((id) => !readIds.has(id));

  const saveRead = useCallback<SaveRead>(async (setIds, read) => {
    const apply = (value: boolean) =>
      setReadIds((current) => {
        const next = new Set(current);
        for (const id of setIds) {
          if (value) next.add(id);
          else next.delete(id);
        }
        return next;
      });
    apply(read);
    setError(null);
    const ok = await putReads(setIds, read);
    if (!ok) {
      apply(!read);
      setError("I couldn't save that just now. Try again in a moment.");
    }
    return ok;
  }, []);

  if (feed.weeks.length === 0) {
    return (
      <div className={joinClasses(atlasStyles.root, styles.page)}>
        <h1 className={styles.title}>New sets</h1>
        <p className={styles.empty}>No new sets in the last few weeks.</p>
      </div>
    );
  }

  return (
    <div className={joinClasses(atlasStyles.root, styles.page)}>
      <div className={styles.topRow}>
        <div>
          <h1 className={styles.title}>New sets</h1>
          <div className={styles.subtitle}>
            {unreadIds.length > 0
              ? `${unreadIds.length} unread`
              : "All caught up"}
          </div>
        </div>
        {unreadIds.length > 0 ? (
          <button
            className={styles.markAll}
            onClick={() => void saveRead(unreadIds, true)}
            type="button"
          >
            Mark all read
          </button>
        ) : null}
      </div>
      <p className={styles.hint}>
        Swipe a stack up or pull it down to move through it. Swipe a card right
        to mark it read.
      </p>
      {error ? <p className={styles.error}>{error}</p> : null}

      {feed.weeks.map((week) => (
        <div className={styles.week} key={week.weekStart}>
          <div className={styles.weekRow}>
            <span className={styles.weekLabel}>
              {formatWeekLabel(week.weekStart)}
            </span>
            <span>
              {week.setCount} {week.setCount === 1 ? "SET" : "SETS"} ADDED
            </span>
          </div>
          <div className={styles.stackGrid}>
            {week.artists.map((stack) => (
              <ArtistStack
                key={`${week.weekStart}-${stack.artistSlug || stack.artistName}`}
                readIds={readIds}
                saveRead={saveRead}
                stack={stack}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
