"use client";

import Link from "next/link";
import { useCallback, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import {
  formatNewSetMeta,
  formatWeekLabel,
  type NewSetArtistStack,
  type NewSetItem,
  type NewSetsFeed,
} from "@/lib/archive/new-sets";

import styles from "./new-sets-inbox.module.css";

// How far (px) a card has to travel before letting go sends it to the back.
const SWIPE_DISTANCE = 84;
const LEAVE_MS = 220;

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

function SetCard({ item, read }: { item: NewSetItem; read: boolean }) {
  const [imageFailed, setImageFailed] = useState(false);
  return (
    <div className={`${styles.card} ${read ? styles.cardRead : ""}`}>
      {item.thumbnailUrl && !imageFailed ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          alt=""
          className={styles.cardImage}
          draggable={false}
          loading="lazy"
          onError={() => setImageFailed(true)}
          src={item.thumbnailUrl}
        />
      ) : (
        <span className={styles.noImage}>NO IMAGE</span>
      )}
      <div className={styles.band}>
        <div className={styles.bandTitle}>{item.title}</div>
        <div className={styles.bandMeta}>{formatNewSetMeta(item)}</div>
      </div>
      {read ? null : <span aria-label="Unread" className={styles.dot} role="img" />}
    </div>
  );
}

function ArtistStack({
  readIds,
  saveRead,
  stack,
}: {
  readIds: ReadonlySet<string>;
  saveRead: SaveRead;
  stack: NewSetArtistStack;
}) {
  // The stack is a ring: the top card is order[0]. Swiping or skipping moves
  // it to the back, so `step` only ever counts forward and the counter stays
  // tied to where you are in the stack.
  const [order, setOrder] = useState(() => stack.sets.map((item) => item.id));
  const [step, setStep] = useState(0);
  const [dragX, setDragX] = useState(0);
  const [leaving, setLeaving] = useState<"left" | "right" | null>(null);
  const [entering, setEntering] = useState<"front" | null>(null);
  const dragRef = useRef<{ id: number; x: number; y: number; horizontal: boolean | null } | null>(null);
  const movedRef = useRef(false);
  const dragXRef = useRef(0);

  const byId = useMemo(() => new Map(stack.sets.map((item) => [item.id, item])), [stack.sets]);
  const total = order.length;
  const top = byId.get(order[0])!;
  const topRead = readIds.has(top.id);
  const unread = stack.sets.filter((item) => !readIds.has(item.id)).length;
  const position = (step % total) + 1;

  const sendTopToBack = useCallback(
    (direction: "left" | "right") => {
      if (leaving) return;
      const leavingId = order[0];
      if (direction === "right" && !readIds.has(leavingId)) {
        void saveRead([leavingId], true);
      }
      setLeaving(direction);
      window.setTimeout(() => {
        setOrder((current) => [...current.slice(1), current[0]]);
        setStep((current) => current + 1);
        setLeaving(null);
        dragXRef.current = 0;
        setDragX(0);
      }, LEAVE_MS);
    },
    [leaving, order, readIds, saveRead],
  );

  const bringBackPrevious = () => {
    if (leaving || total < 2) return;
    setOrder((current) => [current[current.length - 1], ...current.slice(0, -1)]);
    setStep((current) => current - 1 + total);
    // A card that wasn't on screen slides in; one already behind moves up.
    if (total > 3) {
      setEntering("front");
      window.setTimeout(() => setEntering(null), LEAVE_MS);
    }
  };

  const finishDragRef = useRef<() => void>(() => undefined);
  const windowRelease = useRef(() => finishDragRef.current());

  // Drag handling. The release is also caught on the window, so a card can
  // never stay stuck mid-swipe if the pointer is let go somewhere else.
  const finishDrag = useCallback(() => {
    const drag = dragRef.current;
    dragRef.current = null;
    window.removeEventListener("pointerup", windowRelease.current);
    window.removeEventListener("pointercancel", windowRelease.current);
    if (!drag?.horizontal) return;
    const dx = dragXRef.current;
    if (dx >= SWIPE_DISTANCE) sendTopToBack("right");
    else if (dx <= -SWIPE_DISTANCE) sendTopToBack("left");
    else {
      dragXRef.current = 0;
      setDragX(0);
    }
  }, [sendTopToBack]);
  finishDragRef.current = finishDrag;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (leaving || (event.pointerType === "mouse" && event.button !== 0)) return;
    dragRef.current = { horizontal: null, id: event.pointerId, x: event.clientX, y: event.clientY };
    dragXRef.current = 0;
    movedRef.current = false;
    window.addEventListener("pointerup", windowRelease.current);
    window.addEventListener("pointercancel", windowRelease.current);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    // Any real movement means this press wasn't a tap, so it mustn't open the set.
    if (Math.hypot(dx, dy) > 10) movedRef.current = true;
    if (drag.horizontal === null && Math.hypot(dx, dy) > 6) {
      drag.horizontal = Math.abs(dx) > Math.abs(dy);
      if (drag.horizontal) {
        movedRef.current = true;
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // The window listener still catches the release.
        }
      }
    }
    if (drag.horizontal) {
      dragXRef.current = dx;
      setDragX(dx);
    }
  };

  const visible = order.slice(0, Math.min(3, total)).map((id) => byId.get(id)!);
  const swipeHint = dragX > 24 ? (topRead ? "NEXT" : "✓ READ") : dragX < -24 ? "SKIP" : null;
  const topTransform = leaving
    ? `translateX(${leaving === "right" ? 125 : -125}%) rotate(${leaving === "right" ? 8 : -8}deg)`
    : dragX
      ? `translateX(${dragX}px) rotate(${dragX / 28}deg)`
      : undefined;

  return (
    <section aria-label={`${stack.artistName} new sets`} className={styles.stackBlock}>
      <div className={styles.artistRow}>
        <span className={styles.artistName}>{stack.artistName}</span>
        {unread > 0 ? <span className={styles.artistUnread}>{unread} unread</span> : null}
      </div>

      <div className={styles.stack}>
        {visible.map((item, depth) => {
          const isTop = depth === 0;
          const layerClass = [
            styles.layer,
            styles[`depth${depth}`],
            isTop ? styles.topCard : "",
            isTop && dragX && !leaving ? styles.dragging : "",
            isTop && leaving ? styles.leaving : "",
            isTop && entering === "front" ? styles.enterFront : "",
          ].join(" ");

          if (!isTop) {
            return (
              <div aria-hidden className={layerClass} key={item.id}>
                <SetCard item={item} read={readIds.has(item.id)} />
              </div>
            );
          }

          return (
            <div
              className={layerClass}
              key={item.id}
              onDragStart={(event) => event.preventDefault()}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              style={{ opacity: leaving ? 0 : undefined, transform: topTransform }}
            >
              <Link
                aria-label={`Open ${item.title}`}
                className={styles.cardLink}
                draggable={false}
                href={`/sets/${item.slug}`}
                onClickCapture={(event) => {
                  if (movedRef.current) {
                    event.preventDefault();
                    movedRef.current = false;
                  }
                }}
              >
                <SetCard item={item} read={topRead} />
              </Link>
            </div>
          );
        })}

        {swipeHint ? (
          <span className={`${styles.swipeHint} ${dragX < 0 ? styles.swipeHintLeft : ""}`}>{swipeHint}</span>
        ) : null}
      </div>

      <div className={styles.stackControls}>
        <button
          aria-label="Previous set"
          className={styles.navButton}
          disabled={total < 2}
          onClick={bringBackPrevious}
          type="button"
        >
          ‹
        </button>
        <span className={styles.counter}>
          {position} OF {total}
        </span>
        <button
          aria-label="Next set"
          className={styles.navButton}
          disabled={total < 2}
          onClick={() => sendTopToBack("left")}
          type="button"
        >
          ›
        </button>
        <span className={styles.controlsSpacer} />
        {topRead ? (
          <button className={styles.textButton} onClick={() => void saveRead([top.id], false)} type="button">
            Mark unread
          </button>
        ) : (
          <button className={styles.textButtonLime} onClick={() => sendTopToBack("right")} type="button">
            ✓ Mark read
          </button>
        )}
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
      <div className={styles.page}>
        <h1 className={styles.title}>New sets</h1>
        <p className={styles.empty}>No new sets in the last few weeks.</p>
      </div>
    );
  }

  return (
    <div className={styles.page}>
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
      <p className={styles.hint}>Swipe a card right to mark it read, left to skip. Tap a card to open the set.</p>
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
