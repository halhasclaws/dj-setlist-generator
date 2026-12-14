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
// A card counts as seen once it has stayed in front this long, so cards that
// only flash by in a fast flick don't count.
const SEEN_MS = 350;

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

// Ways to show that a stack has looped (a Preview comparison, ?loop=...):
// "count" a "2 of 5" line under the stack, "end" a closing card between the
// last set and the first, "dots" a row of pips that fill as you see each set.
export type LoopStyle = "count" | "end" | "dots";
export const LOOP_STYLES: LoopStyle[] = ["count", "end", "dots"];
const END_ID = "__end__";
// Room for this many cards each way before the rail has to recenter.
const SPAN = 12;
const CENTER = SPAN * SCROLL_STEP;

const rotate = <T,>(list: T[], by: number) => {
  const n = list.length;
  if (n === 0) return list;
  const k = ((by % n) + n) % n;
  return k === 0 ? list : [...list.slice(k), ...list.slice(0, k)];
};

// One artist's new sets as a 3D stack. Swipe the stack up or pull it down to
// move through it: the front card slides away that way and the next one comes
// forward. The stack loops, so it never runs out in either direction. Tap the
// front card to open the set, swipe it right to mark it read (it also goes to
// the back of the loop).
//
// The rail is a native scroller with a snap point per card and room for SPAN
// cards each way from its middle, so quick flicks never wait on anything.
// Each step from the middle moves one more card off. Once the rail has been
// still for a moment, the order rotates by the cards that went by and the
// rail jumps back to the middle without anything moving on screen.
function ArtistStack({
  loopStyle,
  readIds,
  saveRead,
  stack,
}: {
  loopStyle: LoopStyle;
  readIds: ReadonlySet<string>;
  saveRead: SaveRead;
  stack: NewSetArtistStack;
}) {
  const router = useRouter();
  const setCount = stack.sets.length;
  const withEnd = loopStyle === "end" && setCount > 1;
  const [order, setOrder] = useState(() => [
    ...stack.sets.map((item) => item.id),
    ...(withEnd ? [END_ID] : []),
  ]);
  // The card the loop counts from: the first set, unless it was swiped away.
  const [startId, setStartId] = useState(() => stack.sets[0]?.id ?? "");
  const [frontId, setFrontId] = useState(() => stack.sets[0]?.id ?? "");
  const [seen, setSeen] = useState<ReadonlySet<string>>(
    () => new Set(stack.sets[0] ? [stack.sets[0].id] : []),
  );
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
  const frontIdRef = useRef(frontId);
  const seenTimerRef = useRef(0);

  const byId = useMemo(
    () => new Map(stack.sets.map((item) => [item.id, item])),
    [stack.sets],
  );
  const unreadIds = stack.sets
    .filter((item) => !readIds.has(item.id))
    .map((item) => item.id);
  const unread = unreadIds.length;

  // How far the rail is from its middle, in cards (+ swiped up, - pulled down).
  const offset = useCallback(() => {
    const rail = railRef.current;
    if (!rail || orderRef.current.length < 2) return 0;
    return Math.max(
      -SPAN,
      Math.min(SPAN, (rail.scrollTop - CENTER) / SCROLL_STEP),
    );
  }, []);

  // Places every card from the rail's offset q: k = whole cards gone by, f =
  // how far the current front card has moved off (in the direction of q).
  // Card at loop position rel sits at depth rel - f behind the front one.
  const layout = useCallback(() => {
    const q = offset();
    const a = Math.abs(q);
    const k = Math.floor(a + 1e-6);
    const f = Math.max(0, a - k);
    const s = q < 0 ? -1 : 1;
    const list = orderRef.current;
    const n = list.length;
    const ease = Date.now() < easeUntilRef.current;
    list.forEach((id, index) => {
      const card = cardRefs.current.get(id);
      if (!card) return;
      const rel = (((index - k) % n) + n) % n;
      const width = card.offsetWidth || 340;
      let x = 0;
      let y = 0;
      let scale = 1;
      let opacity = 1;
      let z = 1000 - rel * 10;
      if (rel === 0) {
        y = -s * f * CARD_HEIGHT;
        opacity = 1 - f;
      } else {
        const d = rel - f;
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
      card.style.zIndex = String(rel === 0 ? 1001 : z);
      card.style.pointerEvents = rel === 0 ? "auto" : "none";
      card.style.transition =
        leavingIdRef.current === id || ease ? EASE : "none";
      card.tabIndex = rel === 0 ? 0 : -1;
      card.setAttribute("aria-hidden", rel === 0 ? "false" : "true");
    });
    // The card most in view counts as seen.
    const shown = list[Math.round(a) % n];
    if (shown && shown !== frontIdRef.current) {
      frontIdRef.current = shown;
      setFrontId(shown);
      window.clearTimeout(seenTimerRef.current);
      if (shown !== END_ID) {
        seenTimerRef.current = window.setTimeout(() => {
          if (frontIdRef.current !== shown) return;
          setSeen((current) =>
            current.has(shown) ? current : new Set(current).add(shown),
          );
        }, SEEN_MS);
      }
    }
  }, [offset]);

  const scheduleLayout = useCallback(() => {
    window.cancelAnimationFrame(frameRef.current);
    frameRef.current = window.requestAnimationFrame(layout);
  }, [layout]);

  // Folds the cards that went by into the order and puts the rail back in
  // the middle, all in one frame, so nothing moves on screen.
  const normalize = useCallback(
    (next?: (rotated: string[]) => string[]) => {
      const rail = railRef.current;
      const q = offset();
      const k = Math.round(Math.abs(q));
      let list = rotate(orderRef.current, k);
      if (next) list = next(list);
      if (rail && orderRef.current.length > 1) rail.scrollTop = CENTER;
      orderRef.current = list;
      layout();
      setOrder(list);
    },
    [layout, offset],
  );

  useLayoutEffect(() => {
    layout();
  }, [layout, order]);

  // Once the rail has been still (and no finger is on it) for a moment.
  const settle = useCallback(() => {
    const rail = railRef.current;
    if (
      !rail ||
      touchingRef.current ||
      leavingIdRef.current ||
      orderRef.current.length < 2
    )
      return;
    const q = offset();
    const nearest = Math.round(q);
    if (Math.abs(q - nearest) > 0.03) {
      // Snapping didn't finish (or wasn't applied): finish it, then settle again.
      rail.scrollTo({
        behavior: "smooth",
        top: CENTER + nearest * SCROLL_STEP,
      });
      return;
    }
    if (nearest !== 0) normalize();
  }, [normalize, offset]);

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
    rail.scrollTop = orderRef.current.length > 1 ? CENTER : 0;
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
      window.clearTimeout(seenTimerRef.current);
    };
  }, [layout, scheduleLayout, settle]);

  // Leaving the stack (page scroll, tap elsewhere, pointer out) lets a
  // half-moved card fall back into place; the stack stays where it was.
  const resetRail = useCallback(() => {
    const rail = railRef.current;
    if (!rail || orderRef.current.length < 2) return;
    const target = CENTER + Math.round(offset()) * SCROLL_STEP;
    if (rail.scrollTop === target) return;
    rail.scrollTo({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
      top: target,
    });
  }, [offset]);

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
      setSeen((current) =>
        current.has(id) ? current : new Set(current).add(id),
      );
      leavingIdRef.current = id;
      layout();
      window.setTimeout(() => {
        leavingIdRef.current = null;
        dragRef.current = null;
        // The cards behind come forward with the same ease.
        easeUntilRef.current = Date.now() + LEAVE_MS + 50;
        // The swiped card goes last among the sets (before the closing card).
        normalize((list) => {
          const rest = list.filter((cardId) => cardId !== id);
          const end = rest.indexOf(END_ID);
          return end < 0
            ? [...rest, id]
            : [...rest.slice(0, end), id, ...rest.slice(end)];
        });
        setStartId((current) => {
          if (current !== id) return current;
          const sets = orderRef.current.filter((cardId) => cardId !== END_ID);
          return sets[0] ?? current;
        });
        settle();
      }, LEAVE_MS);
    },
    [layout, normalize, readIds, saveRead, settle],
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
      id === END_ID ||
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
  const movable = order.length > 1;

  // Where the front card sits in the loop, counted from the start card.
  const setsInLoop = order.filter((id) => id !== END_ID);
  const startIndex = Math.max(0, setsInLoop.indexOf(startId));
  const loopSets = rotate(setsInLoop, startIndex);
  const position = loopSets.indexOf(frontId);
  const seenAll = seen.size >= setCount;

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
          {order.map((id, index) => {
            if (id === END_ID) {
              return (
                <article
                  aria-label={`End of ${stack.artistName}: all ${setCount} sets`}
                  className={joinClasses(styles.card, styles.endCard)}
                  key={id}
                  onPointerDown={(event) => onPointerDown(event, id)}
                  ref={(node) => {
                    if (node) cardRefs.current.set(id, node);
                    else cardRefs.current.delete(id);
                  }}
                  style={{
                    height: CARD_HEIGHT,
                    top: PEEK * DEPTH,
                    zIndex: order.length - index,
                  }}
                >
                  <span className={styles.endTitle}>
                    That&apos;s all {setCount} from {stack.artistName}
                  </span>
                  <span className={styles.endNote}>
                    {unread > 0
                      ? `${unread} still unread · keep going to start over`
                      : "Keep going to start over"}
                  </span>
                </article>
              );
            }
            const item = byId.get(id)!;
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
                  zIndex: order.length - index,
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
        {/* A snap point per card, SPAN cards each way from the middle. */}
        {movable
          ? Array.from({ length: 2 * SPAN + 1 }, (_, step) => (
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
          style={{ height: movable ? 2 * SPAN * SCROLL_STEP : 0 }}
        />
      </div>

      {movable && loopStyle === "count" ? (
        <div className={styles.loopLine} aria-live="polite">
          <span>
            {position >= 0 ? position + 1 : setCount} of {setCount}
          </span>
          {seenAll ? <span className={styles.loopDone}>seen all</span> : null}
        </div>
      ) : null}
      {movable && loopStyle === "dots" ? (
        <div className={styles.loopLine}>
          <span
            aria-label={`${seen.size} of ${setCount} seen`}
            className={styles.pips}
            role="img"
          >
            {loopSets.map((id, index) => (
              <span
                className={joinClasses(
                  styles.pip,
                  seen.has(id) && styles.pipSeen,
                  index === position && styles.pipCurrent,
                )}
                key={id}
              />
            ))}
          </span>
          {seenAll ? <span className={styles.loopDone}>seen all</span> : null}
        </div>
      ) : null}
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
  // Preview comparison: ?loop=count|end|dots picks how a stack shows it looped.
  const [loopStyle, setLoopStyle] = useState<LoopStyle>("count");
  useEffect(() => {
    const asked = new URLSearchParams(window.location.search).get("loop");
    if (LOOP_STYLES.includes(asked as LoopStyle))
      setLoopStyle(asked as LoopStyle);
  }, []);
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
                key={`${week.weekStart}-${stack.artistSlug || stack.artistName}-${loopStyle}`}
                loopStyle={loopStyle}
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
