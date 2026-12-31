"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

// Takes a book down from a shelf. A spine marked with the attributes from
// src/lib/pull.ts is a link to Goodreads like any other until it's clicked;
// then the book tips out of its place, comes to the middle of the screen and
// turns to show its front cover, which is the link to Goodreads now. "Put it
// back" (or Escape, or a click anywhere else) sends it home the way it came.
//
// The book is a box with six faces. Its spine is the one on the shelf, classes
// and lettering copied over, so nothing changes hands at the moment it leaves:
// it starts out exactly over its own place, at the shelf's scale.
//
// A book lying flat in a pile is the same box on its side, head to the left
// and cover up. It slides out of the pile endways instead of tipping off a
// shelf, and stands up as it turns.

type Pulled = {
  /** Where it lives on the shelf. */
  spine: HTMLElement;
  /** Lying in a pile, so that its spine runs across the page, not up it. */
  flat: boolean;
  href: string | null;
  cover: string | null;
  title: string;
  author: string;
  detail: string;
  /** The shelf spine's classes and lettering, for the book's own. */
  spineClass: string;
  spineHtml: string;
  /** Which of the spine colours it is, for the faces with no picture on them. */
  tone: string;
  /** The custom properties the spine's own styles read from around it. */
  spineVars: Record<string, string>;
  /** The spine as it stands on the shelf, in pixels: how thick, and how tall. */
  spineWidth: number;
  spineHeight: number;
  /** How tall the book is held up, and the widest it can be on this screen. */
  height: number;
  widest: number;
};

/** A cover that has loaded, and its width over its height. */
type Art = { src: string; ratio: number };

/** What a cover's proportions are until it loads, or if it never does. */
const usualRatio = 0.655;

/** How far round the book stops: face on, less enough to still see its spine. */
const rest = 16;

const arts = new Map<string, Promise<Art | null>>();

/**
 * The cover, loaded and measured. The shelves keep Goodreads' covers 300
 * pixels tall, which is small for a book held up to the screen, so this asks
 * for a bigger one first and settles for the one it was given.
 */
function loadArt(cover: string): Promise<Art | null> {
  let art = arts.get(cover);
  if (!art) {
    const load = (src: string) =>
      new Promise<Art | null>((resolve) => {
        const image = new Image();
        image.onload = () =>
          resolve(
            image.naturalHeight > 1 ? { src, ratio: image.naturalWidth / image.naturalHeight } : null,
          );
        image.onerror = () => resolve(null);
        image.src = src;
      });
    const bigger = cover.replace(/\._SY300_(?=\.\w+$)/, "._SY800_");
    art = load(bigger).then((got) => got ?? (bigger === cover ? null : load(cover)));
    arts.set(cover, art);
  }
  return art;
}

/**
 * Keeps the page from scrolling away under a book that's out. Where the
 * scrollbar takes up room, the same room is left in its place, or the page
 * would shift sideways and the book would come home to the wrong spot.
 */
function holdPage(still: boolean) {
  const root = document.documentElement;
  root.style.paddingRight = still ? `${window.innerWidth - root.clientWidth}px` : "";
  root.style.overflow = still ? "hidden" : "";
}

const wait = (ms: number) => new Promise<null>((resolve) => setTimeout(resolve, ms, null));

/** Runs an animation and leaves the element as it ends. */
const play = (element: Element, frames: Keyframe[], options: KeyframeAnimationOptions) =>
  element.animate(frames, { fill: "both", ...options }).finished.catch(() => null);

const pullableFrom = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>("[data-pull]") : null;

/** Short and wide, as a phone on its side is: the caption goes beside the book. */
const lowScreen = "(max-height: 30rem) and (min-aspect-ratio: 1/1)";

export function PulledBook() {
  const [pulled, setPulled] = useState<Pulled | null>(null);
  const [art, setArt] = useState<Art | null>(null);

  const dialog = useRef<HTMLDialogElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const mover = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const book = useRef<HTMLDivElement>(null);
  const caption = useRef<HTMLDivElement>(null);

  /** The book that's out, and how far along it is. */
  const out = useRef<Pulled | null>(null);
  const state = useRef<"shelved" | "leaving" | "out" | "returning">("shelved");
  /** Asked to go back before it had finished coming out. */
  const recalled = useRef(false);
  const width = useRef(0);

  /** The book is home: show the spine on the shelf again and clear up. */
  const shelve = useCallback(() => {
    const was = out.current;
    if (!was) return;
    out.current = null;
    state.current = "shelved";
    recalled.current = false;
    // Before the dialog closes, so that focus can go back to it.
    was.spine.style.visibility = "";
    holdPage(false);
    if (dialog.current?.open) dialog.current.close();
    setPulled(null);
    setArt(null);
  }, []);

  /**
   * The two ends of the trip, for the moment: over the book's place on the
   * shelf, and tipped out of it towards the reader. Measured each time, since
   * the page can have moved under the book while it was out.
   */
  const places = useCallback((of: Pulled) => {
    const at = mover.current!;
    const rect = of.spine.getBoundingClientRect();
    const x = rect.left + rect.width / 2 - (at.offsetLeft + at.offsetWidth / 2);
    const y = rect.top + rect.height / 2 - (at.offsetTop + at.offsetHeight / 2);
    const shrunk = of.spineHeight / of.height;
    // Turned spine out, the book is pushed back by half its width, which
    // leaves the spine where the screen is and so the size it is on the shelf.
    const back = `translateZ(${-width.current / 2}px)`;
    if (of.flat) {
      // On its side, a quarter turn from upright. It comes out of the pile
      // the way the hand would take it: endways, and a little nearer.
      const out = x + rect.width * 0.14;
      return {
        shelf: `translate(${x}px, ${y}px) rotate(-90deg) scale(${shrunk})`,
        tipped: `translate(${out}px, ${y}px) rotate(-90deg) scale(${shrunk * 1.06})`,
        held: "translate(0px, 0px) rotate(0deg) scale(1)",
        spineOut: `${back} rotateX(0deg) rotateY(90deg)`,
        spineTipped: `${back} rotateX(0deg) rotateY(90deg)`,
        coverOut: `translateZ(0px) rotateX(0deg) rotateY(${rest}deg)`,
      };
    }
    // Tipped out by its head, it's nearer and so bigger, with its foot still
    // on the shelf.
    const up = y - rect.height * 0.13;
    return {
      shelf: `translate(${x}px, ${y}px) rotate(0deg) scale(${shrunk})`,
      tipped: `translate(${x}px, ${up}px) rotate(0deg) scale(${shrunk * 1.14})`,
      held: "translate(0px, 0px) rotate(0deg) scale(1)",
      spineOut: `${back} rotateX(0deg) rotateY(90deg)`,
      spineTipped: `${back} rotateX(-9deg) rotateY(90deg)`,
      coverOut: `translateZ(0px) rotateX(0deg) rotateY(${rest}deg)`,
    };
  }, []);

  const putBack = useCallback(async () => {
    const it = out.current;
    if (!it || state.current === "returning") return;
    if (state.current === "leaving") {
      recalled.current = true;
      return;
    }
    state.current = "returning";
    const still = !window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
    if (still) {
      await play(dialog.current!, [{ opacity: 1 }, { opacity: 0 }], { duration: 140 });
      if (out.current === it) shelve();
      return;
    }
    const to = places(it);
    const turn = { duration: 520, easing: "cubic-bezier(0.4, 0, 0.3, 1)" };
    const spineFace = book.current!.querySelector(".pulled-spine")!;
    await Promise.all([
      play(mover.current!, [{ transform: to.held }, { transform: to.tipped }], turn),
      play(book.current!, [{ transform: to.coverOut }, { transform: to.spineTipped }], turn),
      play(stage.current!, [{ filter: shadow(1) }, { filter: shadow(0) }], turn),
      play(spineFace, [{ filter: "brightness(0.86)" }, { filter: "brightness(1)" }], turn),
      play(veil.current!, [{ opacity: 1 }, { opacity: 0 }], turn),
      play(caption.current!, [{ opacity: 1 }, { opacity: 0 }], { duration: 160 }),
    ]);
    if (out.current !== it) return;
    const slide = { duration: 220, easing: "cubic-bezier(0.3, 0, 0.4, 1)" };
    await Promise.all([
      play(mover.current!, [{ transform: to.tipped }, { transform: to.shelf }], slide),
      play(book.current!, [{ transform: to.spineTipped }, { transform: to.spineOut }], slide),
    ]);
    if (out.current === it) shelve();
  }, [places, shelve]);

  const pull = useCallback(
    async (spine: HTMLElement) => {
      if (out.current) return;
      const rect = spine.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const { innerWidth: across, innerHeight: down } = window;
      const beside = window.matchMedia(lowScreen).matches;
      // Room for the caption: under the book, or beside it on a low screen.
      const widest = (beside ? across * 0.45 : across) - 48;
      const height = Math.max(
        120,
        Math.min(480, beside ? down - 72 : Math.min(down * 0.62, down - 264), widest / 0.8),
      );
      const flat = spine.dataset.pull === "flat";
      const styles = getComputedStyle(spine);
      const it: Pulled = {
        spine,
        flat,
        href: spine.getAttribute("href"),
        cover: spine.dataset.cover || null,
        title: spine.dataset.title ?? "",
        author: spine.dataset.author ?? "",
        detail: spine.dataset.detail ?? "",
        spineClass: spine.className,
        spineHtml: spine.innerHTML,
        tone: [...spine.classList].find((name) => /^spine-/.test(name)) ?? "spine-owned",
        // How far a pile's book is inked in comes from the list item around it.
        spineVars: Object.fromEntries(
          ["--read"].map((name) => [name, styles.getPropertyValue(name)]).filter(([, value]) => value),
        ),
        // Across the page is how thick a standing book is, and how tall a lying one.
        spineWidth: flat ? rect.height : rect.width,
        spineHeight: flat ? rect.width : rect.height,
        height,
        widest,
      };
      out.current = it;
      state.current = "leaving";
      width.current = Math.min(height * usualRatio, widest);
      flushSync(() => {
        setArt(null);
        setPulled(it);
      });
      dialog.current!.showModal();
      holdPage(true);

      const started = performance.now();
      const loading = it.cover ? loadArt(it.cover) : Promise.resolve(null);
      /** Puts the cover on the book, and makes the book the shape of its cover. */
      const dress = (cover: Art | null) => {
        if (!cover || out.current !== it) return;
        width.current = Math.min(height * cover.ratio, widest);
        flushSync(() => setArt(cover));
      };

      const still = !window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
      const from = places(it);
      mover.current!.style.transform = still ? from.held : from.shelf;
      book.current!.style.transform = still ? from.coverOut : from.spineOut;
      spine.style.visibility = "hidden";

      if (still) {
        // No trip across the screen: the book is simply there, and then isn't.
        dialog.current!.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140 });
        loading.then(dress);
      } else {
        veil.current!.style.opacity = "0";
        caption.current!.style.opacity = "0";
        const slide = { duration: 240, easing: "cubic-bezier(0.3, 0, 0.3, 1)" };
        await Promise.all([
          play(mover.current!, [{ transform: from.shelf }, { transform: from.tipped }], slide),
          play(book.current!, [{ transform: from.spineOut }, { transform: from.spineTipped }], slide),
        ]);
        // The cover has had since the press to arrive. A little longer, while
        // only the spine shows, saves the book changing shape in mid-air.
        dress(await Promise.race([loading, wait(Math.max(0, 700 - (performance.now() - started)))]));
        // Or later still, if it must.
        loading.then(dress);
        if (out.current !== it) return;
        const to = places(it);
        const turn = { duration: 680, easing: "cubic-bezier(0.3, 0, 0.2, 1)" };
        const spineFace = book.current!.querySelector(".pulled-spine")!;
        await Promise.all([
          play(mover.current!, [{ transform: to.tipped }, { transform: to.held }], turn),
          play(book.current!, [{ transform: to.spineTipped }, { transform: to.coverOut }], turn),
          play(stage.current!, [{ filter: shadow(0) }, { filter: shadow(1) }], turn),
          play(spineFace, [{ filter: "brightness(1)" }, { filter: "brightness(0.86)" }], turn),
          play(veil.current!, [{ opacity: 0 }, { opacity: 1 }], turn),
          play(
            caption.current!,
            [
              { opacity: 0, transform: "translateY(0.5rem)" },
              { opacity: 1, transform: "none" },
            ],
            { duration: 320, delay: 400, easing: "ease-out" },
          ),
        ]);
        if (out.current !== it) return;
      }
      state.current = "out";
      if (recalled.current) putBack();
    },
    [places, putBack],
  );

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      // A click with a key held is asking for a new tab, and gets the link.
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const spine = pullableFrom(event.target);
      if (!spine) return;
      event.preventDefault();
      pull(spine);
    };
    // A head start on the cover, for a book that looks about to be taken
    // down: one that's pressed, or reached with the keyboard, or that the
    // pointer has stopped on rather than passed over on its way elsewhere.
    let lingering: ReturnType<typeof setTimeout> | undefined;
    const fetchFor = (target: EventTarget | null) => {
      const cover = pullableFrom(target)?.dataset.cover;
      if (cover) loadArt(cover);
    };
    const onPress = (event: Event) => fetchFor(event.target);
    const onHover = (event: PointerEvent) => {
      clearTimeout(lingering);
      if (event.pointerType === "mouse" && pullableFrom(event.target)) {
        lingering = setTimeout(fetchFor, 120, event.target);
      }
    };
    document.addEventListener("click", onClick);
    document.addEventListener("pointerdown", onPress);
    document.addEventListener("focusin", onPress);
    document.addEventListener("pointerover", onHover);
    return () => {
      clearTimeout(lingering);
      document.removeEventListener("click", onClick);
      document.removeEventListener("pointerdown", onPress);
      document.removeEventListener("focusin", onPress);
      document.removeEventListener("pointerover", onHover);
    };
  }, [pull]);

  // Leaving the page with a book out, by the back button say, leaves the
  // shelf as it was found.
  useEffect(
    () => () => {
      if (!out.current) return;
      out.current.spine.style.visibility = "";
      out.current = null;
      holdPage(false);
    },
    [],
  );

  if (!pulled) return null;

  const { title, author, detail, href, tone } = pulled;
  const grown = pulled.height / pulled.spineHeight;
  const face = (
    <>
      <span className="pulled-lettering">
        <span className="pulled-lettering-title">{title}</span>
        {author && <span className="pulled-lettering-author">{author}</span>}
      </span>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {art && <img src={art.src} alt="" draggable={false} />}
    </>
  );
  return (
    <dialog
      ref={dialog}
      className="pulled"
      aria-label={author ? `${title} by ${author}` : title}
      onCancel={(event) => {
        event.preventDefault();
        putBack();
      }}
      onClose={shelve}
      style={
        {
          "--pulled-width": `${Math.min(pulled.height * (art?.ratio ?? usualRatio), pulled.widest)}px`,
          "--pulled-height": `${pulled.height}px`,
          "--pulled-thick": `${pulled.spineWidth * grown}px`,
          "--spine-width": `${pulled.spineWidth}px`,
          "--spine-height": `${pulled.spineHeight}px`,
          "--spine-grown": grown,
        } as React.CSSProperties
      }
    >
      <div className="pulled-veil" ref={veil} onClick={putBack} />
      <div className="pulled-mover" ref={mover}>
        <div className="pulled-stage" ref={stage}>
          <div className="pulled-book" ref={book}>
            {href ? (
              <a
                href={href}
                className={`pulled-face pulled-front ${tone}`}
                aria-label={`${title} on Goodreads`}
                title="Open on Goodreads"
              >
                {face}
              </a>
            ) : (
              <span className={`pulled-face pulled-front ${tone}`}>{face}</span>
            )}
            <span className={`pulled-face pulled-back ${tone}`} />
            <span
              className={`pulled-face pulled-spine ${pulled.flat ? "pulled-spine-flat " : ""}${pulled.spineClass}`}
              style={pulled.spineVars as React.CSSProperties}
              aria-hidden="true"
              // The shelf's own spine, as this page drew it.
              dangerouslySetInnerHTML={{ __html: pulled.spineHtml }}
            />
            <span className="pulled-face pulled-pages pulled-fore" />
            <span className="pulled-face pulled-pages pulled-head" />
            <span className="pulled-face pulled-pages pulled-tail" />
          </div>
        </div>
      </div>
      <div className="pulled-caption" ref={caption}>
        <p className="pulled-title">
          <em>{title}</em>
        </p>
        {author && <p className="pulled-author">by {author}</p>}
        {detail && (
          <p className="meta pulled-detail">
            {detail.split(" · ").map((part) => (
              <span key={part}>{part}</span>
            ))}
          </p>
        )}
        <p className="pulled-actions meta">
          <button type="button" onClick={putBack}>
            Put it back
          </button>
          {href && <a href={href}>Open on Goodreads</a>}
        </p>
      </div>
    </dialog>
  );
}

/** The shadow under the book: none on the shelf, all of it (1) held up. */
function shadow(much: number) {
  return `drop-shadow(0 ${1.1 * much}rem ${1.6 * much}rem rgb(0 0 0 / ${0.3 * much}))`;
}
