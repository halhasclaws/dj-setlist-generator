"use client";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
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
  computeAtlasTopCardId,
  isHoverCapablePointer,
  useAtlasStackTouch,
} from "./use-atlas-stack-touch";

// How far (px) a card has to be dragged right before letting go marks it read
// and sends it to the back of the stack.
const SWIPE_DISTANCE = 84;
// Matches the atlas card's `transition: transform 0.2s ease`.
const LEAVE_MS = 200;
// The artist page's Set Atlas shows up to four cards of a stack at once.
const MAX_VISIBLE_CARDS = 4;

type SaveRead = (setIds: string[], read: boolean) => Promise<boolean>;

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

// One artist's new sets as a Set Atlas stack: scroll the stack to move through
// it, tap a card to open the set, swipe a card right to mark it read. A swiped
// card goes to the back of the stack, so the next set takes its place.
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
  const [latchedId, setLatchedId] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; x: number } | null>(null);
  const [leavingId, setLeavingId] = useState<string | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const engagedRef = useRef(false);
  const pendingTapIdRef = useRef<string | null>(null);
  const pressRef = useRef<{ id: string; pointerId: number; x: number; y: number; horizontal: boolean | null } | null>(
    null,
  );
  const dragXRef = useRef(0);
  const movedRef = useRef(false);

  const byId = useMemo(() => new Map(stack.sets.map((item) => [item.id, item])), [stack.sets]);
  const cards = order.map((id) => byId.get(id)!);
  const unread = stack.sets.filter((item) => !readIds.has(item.id)).length;

  const resetRail = useCallback(() => {
    railRef.current?.scrollTo({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      top: 0,
    });
  }, []);

  useAtlasStackTouch({
    engagedRef,
    onExit: () => {
      setLatchedId(null);
      resetRail();
    },
    onLatch: (cardId) => setLatchedId(cardId),
    pendingTapIdRef,
    railRef,
  });

  // After a card goes to the back, the next card sits where it was: on touch,
  // latch it so the stack stays on the same spot.
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    let frame = 0;
    if (rail.style.scrollSnapType) {
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => {
          rail.style.scrollSnapType = "";
        });
      });
    }
    if (!isHoverCapablePointer() && engagedRef.current) setLatchedId(computeAtlasTopCardId(rail));
    return () => window.cancelAnimationFrame(frame);
  }, [order]);

  const sendToBack = useCallback(
    (id: string) => {
      if (!readIds.has(id)) void saveRead([id], true);
      setLeavingId(id);
      window.setTimeout(() => {
        // Scroll snapping would follow the moved card to the back of the
        // rail; pause it while the order changes (restored after layout).
        const rail = railRef.current;
        if (rail) rail.style.scrollSnapType = "none";
        setOrder((current) => [...current.filter((cardId) => cardId !== id), id]);
        setLeavingId(null);
        setDrag(null);
        dragXRef.current = 0;
      }, LEAVE_MS);
    },
    [readIds, saveRead],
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
    if (dragXRef.current >= SWIPE_DISTANCE) {
      sendToBack(press.id);
    } else {
      dragXRef.current = 0;
      setDrag(null);
    }
  }, [sendToBack]);
  finishPressRef.current = finishPress;

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>, id: string) => {
    if (leavingId || (event.pointerType === "mouse" && event.button !== 0)) return;
    pressRef.current = { horizontal: null, id, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    dragXRef.current = 0;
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
      // Only a rightward drag is a swipe; anything else is left to the rail.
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
      const x = Math.max(0, dx);
      dragXRef.current = x;
      setDrag({ id: press.id, x });
    }
  };

  const openSet = (item: NewSetItem) => router.push(`/sets/${item.slug}`);

  const visibleCards = Math.min(MAX_VISIBLE_CARDS, cards.length);
  const railHeight = `calc(var(--artist-card-height) + ${visibleCards - 1} * var(--artist-card-step))`;
  const railStyle = {
    "--artist-cards-visible": visibleCards,
    flex: "0 0 auto",
    height: railHeight,
    maxHeight: railHeight,
    // Keep the rail where it is when a swiped card moves to the back, so the
    // next set takes the swiped card's place instead of the view following it.
    overflowAnchor: "none",
    // A swiped card slides out sideways without scrolling the rail.
    overflowX: "hidden",
    // A single card has nothing to scroll to.
    overflowY: cards.length > 1 ? undefined : "hidden",
  } as CSSProperties;

  return (
    <section aria-label={`${stack.artistName} new sets`} className={styles.stackBlock}>
      <div className={styles.artistRow}>
        <span className={styles.artistName}>{stack.artistName}</span>
        {unread > 0 ? <span className={styles.artistUnread}>{unread} unread</span> : null}
      </div>

      <div
        className="artist-grid atlas-set-grid"
        onPointerLeave={() => {
          if (!isHoverCapablePointer()) return;
          setLatchedId(null);
          resetRail();
        }}
        ref={railRef}
        style={railStyle}
      >
        {cards.map((item, index) => {
          const read = readIds.has(item.id);
          const dragging = drag?.id === item.id;
          const leaving = leavingId === item.id;
          const transform = leaving ? "translateX(115%)" : dragging && drag.x ? `translateX(${drag.x}px)` : undefined;

          return (
            <article
              {...{ [ATLAS_CARD_ID_ATTRIBUTE]: item.id }}
              aria-label={`${item.title}${read ? "" : ", unread"}`}
              className={joinClasses(
                "artist-card",
                "atlas-set-card",
                latchedId === item.id && "hover-latched",
                styles.swipeCard,
                dragging && !leaving && styles.dragging,
              )}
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
                  // First tap brings a card to the top; a tap on the top card opens it.
                  if (latchedId !== item.id) {
                    engagedRef.current = true;
                    setLatchedId(item.id);
                    return;
                  }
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
              role="button"
              style={{ transform, zIndex: cards.length - index }}
              tabIndex={0}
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
    </section>
  );
}

export function NewSetsInbox({ feed }: { feed: NewSetsFeed }) {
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
      <p className={styles.hint}>Scroll a stack to move through it. Swipe a card right to mark it read.</p>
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
                stack={stack}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
