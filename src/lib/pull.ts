// What a spine on a shelf says about its book, for src/components/pulled-book.tsx
// to take it down and show its cover. It goes on the spine as data attributes,
// so the shelves stay plain links to Goodreads until a click says otherwise.

export type Pullable = {
  title: string;
  author: string;
  /** The Goodreads cover, or one of our own from public/covers/. */
  cover: string | null;
  /** What goes under the title: "1967 · Paperback · 417 pages · Read". */
  details: (string | number | null | false | undefined)[];
  /** Lying flat in a pile, spine out, rather than standing on a shelf. */
  flat?: boolean;
};

export function pullable({ title, author, cover, details, flat = false }: Pullable) {
  return {
    "data-pull": flat ? "flat" : "",
    "data-title": title,
    "data-author": author,
    "data-cover": cover ?? undefined,
    "data-detail": details.filter(Boolean).join(" · "),
  };
}
