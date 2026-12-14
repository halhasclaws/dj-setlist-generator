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

// Which way a finger moves a stack on. "up" (the release): push the stack up
// and the front card slides up and away. "pull" (a Preview experiment): pull
// the stack down and the front card slides down and away.
export type StackScroll = "up" | "pull";
const SCROLL_STORAGE_KEY = "new-sets-stack-scroll";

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

const joinClasses = (...names: Array<string | false | null | undefined>) => names.filter(Boolean).join(" ");

function CardArt({ item }: { item: NewSetItem }) {
  const [imageFailed, setImageFailed] = useState(false);
  return item.thumbnailUrl && !imageFailed ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={item.title} draggable={false} loading="lazy" onError={() => setImageFailed(true)} src={item.thumbnailUrl} />
  ) : (
    <div aria-hidden="true" className="set-card-fallback" />
  );
}

// One artist's new sets as a 3D stack that moves like the artist page's Set
// Atlas: scroll the stack to move through it (the front card slides up and
// away, the next one comes forward), tap the front card to open the set,
// swipe it right to mark it read. A swiped card goes to the back of the
// stack, so the next set takes its place.
function ArtistStack({
  readIds,
  saveRead,
  scroll,
  stack,
}: {
  readIds: ReadonlySet<string>;
  saveRead: SaveRead;
  scroll: StackScroll;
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
  const pressRef = useRef<{ id: string; pointerId: number; x: number; y: number; horizontal: boolean | null } | null>(
    null,
  );
  const dragRef = useRef<{ id: string; x: number } | null>(null);
  const leavingIdRef = useRef<string | null>(null);
  const easeUntilRef = useRef(0);
  const movedRef = useRef(false);
  const frameRef = useRef(0);
  const pullRef = useRef(scroll === "pull");
  pullRef.current = scroll === "pull";

  const byId = useMemo(() => new Map(stack.sets.map((item) => [item.id, item])), [stack.sets]);
  const cards = order.map((id) => byId.get(id)!);
  const unreadIds = stack.sets.filter((item) => !readIds.has(item.id)).map((item) => item.id);
  const unread = unreadIds.length;

  // Places every card from the rail's scroll position. Card i sits at
  // d = i - position: d < 0 has gone up and away, d = 0 is the front card,
  // d > 0 waits behind it with only its top edge showing.
  const layout = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    // Pulling down runs the rail backwards: it starts scrolled to its end, and
    // scrolling back towards the top moves the stack on.
    const range = (orderRef.current.length - 1) * SCROLL_STEP;
    const position = (pullRef.current ? range - rail.scrollTop : rail.scrollTop) / SCROLL_STEP;
    const front = Math.min(orderRef.current.length - 1, Math.max(0, Math.round(position)));
    const ease = Date.now() < easeUntilRef.current;
    orderRef.current.forEach((id, index) => {
      const card = cardRefs.current.get(id);
      if (!card) return;
      const width = card.offsetWidth || 340;
      const d = index - position;
      let x = 0;
      let y = 0;
      let scale = 1;
      let opacity = 1;
      if (d < 0) {
        y = Math.max(d, -1) * CARD_HEIGHT * (pullRef.current ? -1 : 1);
        opacity = Math.max(0, 1 + d);
      } else {
        const depth = Math.min(d, DEPTH);
        y = -depth * PEEK;
        scale = 1 - (depth * 2 * INSET) / width;
        opacity = d > DEPTH ? Math.max(0, DEPTH + 1 - d) : 1;
      }
      const drag = dragRef.current;
      if (leavingIdRef.current === id) {
        x = width * 1.15;
      } else if (drag?.id === id) {
        x = drag.x;
      }
      card.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
      card.style.opacity = String(opacity);
      card.style.zIndex = String(1000 - Math.round(d * 10));
      card.style.pointerEvents = index === front ? "auto" : "none";
      card.style.transition = leavingIdRef.current === id || ease ? EASE : "none";
      card.tabIndex = index === front ? 0 : -1;
      card.setAttribute("aria-hidden", index === front ? "false" : "true");
    });
  }, []);

  const scheduleLayout = useCallback(() => {
    window.cancelAnimationFrame(frameRef.current);
    frameRef.current = window.requestAnimationFrame(layout);
  }, [layout]);

  // Start each stack on its first card: the top of the rail, or its end when
  // pulling down moves the stack.
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    rail.scrollTop = scroll === "pull" ? (orderRef.current.length - 1) * SCROLL_STEP : 0;
    layout();
  }, [layout, scroll]);

  useLayoutEffect(() => {
    layout();
  }, [layout, order]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    rail.addEventListener("scroll", scheduleLayout, { passive: true });
    window.addEventListener("resize", scheduleLayout);
    return () => {
      rail.removeEventListener("scroll", scheduleLayout);
      window.removeEventListener("resize", scheduleLayout);
      window.cancelAnimationFrame(frameRef.current);
    };
  }, [scheduleLayout]);

  const resetRail = useCallback(() => {
    railRef.current?.scrollTo({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      top: pullRef.current ? (orderRef.current.length - 1) * SCROLL_STEP : 0,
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
        setOrder((current) => [...current.filter((cardId) => cardId !== id), id]);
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
    if (leavingIdRef.current || (event.pointerType === "mouse" && event.button !== 0)) return;
    pressRef.current = { horizontal: null, id, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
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
  const scrollRange = (cards.length - 1) * SCROLL_STEP;

  return (
    <section aria-label={`${stack.artistName} new sets`} className={styles.stackBlock}>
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
        style={{ height: STAGE_HEIGHT, overflowY: cards.length > 1 ? "auto" : "hidden" }}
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
                style={{ height: CARD_HEIGHT, top: PEEK * DEPTH, zIndex: cards.length - index }}
              >
                <CardArt item={item} />
                <div className="artist-detail">
                  <h3>{item.title}</h3>
                  <p>{formatNewSetMeta(item)}</p>
                </div>
                {read ? null : <span aria-hidden="true" className={styles.dot} />}
              </article>
            );
          })}
        </div>
        {/* One snap point per card, like the atlas rail's snapping cards. Keyed
            by place, not by card, so sending a card to the back never moves the
            snap point the rail is resting on (Chrome would follow it). */}
        {cards.map((item, index) => (
          <span aria-hidden="true" className={styles.snapPoint} key={`snap-${index}`} style={{ top: index * SCROLL_STEP }} />
        ))}
        <div aria-hidden="true" style={{ height: scrollRange }} />
      </div>
    </section>
  );
}

export function NewSetsInbox({ feed, scrollChoice = false }: { feed: NewSetsFeed; scrollChoice?: boolean }) {
  // Preview offers both scroll directions to compare, starting with pull down;
  // Production keeps push up.
  const [scroll, setScroll] = useState<StackScroll>(scrollChoice ? "pull" : "up");
  useEffect(() => {
    if (!scrollChoice) return;
    try {
      const saved = window.localStorage.getItem(SCROLL_STORAGE_KEY);
      if (saved === "up" || saved === "pull") setScroll(saved);
    } catch {
      // Storage can be unavailable; the default stands.
    }
  }, [scrollChoice]);
  const chooseScroll = (value: StackScroll) => {
    setScroll(value);
    try {
      window.localStorage.setItem(SCROLL_STORAGE_KEY, value);
    } catch {
      // Not remembered, still applied.
    }
  };
  const [readIds, setReadIds] = useState<Set<string>>(
    () => new Set(feed.weeks.flatMap((week) => week.artists.flatMap((stack) => stack.sets.filter((item) => item.read).map((item) => item.id)))),
  );
  const [error, setError] = useState<string | null>(null);
  const allIds = useMemo(
    () => feed.weeks.flatMap((week) => week.artists.flatMap((stack) => stack.sets.map((item) => item.id))),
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
          <div className={styles.subtitle}>{unreadIds.length > 0 ? `${unreadIds.length} unread` : "All caught up"}</div>
        </div>
        {unreadIds.length > 0 ? (
          <button className={styles.markAll} onClick={() => void saveRead(unreadIds, true)} type="button">
            Mark all read
          </button>
        ) : null}
      </div>
      <p className={styles.hint}>
        {scroll === "pull" ? "Pull a stack down to move through it." : "Scroll a stack to move through it."} Swipe a card
        right to mark it read.
      </p>
      {scrollChoice ? (
        <div className={styles.scrollChoice} role="group" aria-label="Stack scroll direction (Preview only)">
          <span>Preview · stack moves on</span>
          {(
            [
              ["up", "Swipe up"],
              ["pull", "Pull down"],
            ] as const
          ).map(([value, label]) => (
            <button
              aria-pressed={scroll === value}
              className={joinClasses(styles.scrollOption, scroll === value && styles.scrollOptionActive)}
              key={value}
              onClick={() => chooseScroll(value)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {error ? <p className={styles.error}>{error}</p> : null}

      {feed.weeks.map((week) => (
        <div className={styles.week} key={week.weekStart}>
          <div className={styles.weekRow}>
            <span className={styles.weekLabel}>{formatWeekLabel(week.weekStart)}</span>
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
                scroll={scroll}
                stack={stack}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
