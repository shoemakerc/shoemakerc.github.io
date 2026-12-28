import fs from "node:fs";
import path from "node:path";

// Four sources make up the shelf:
//
// - content/goodreads.json, a snapshot of the Goodreads shelves written by
//   scripts/sync-goodreads.mjs. This is where reading gets tracked now.
// - content/reading.md, the README from github.com/shoemakerc/books, which was
//   the reading list before Goodreads. Format: `## Section` headings, then
//   `* _Title_ by Author` bullets, where ~~struck~~ means read and **bold**
//   means currently reading. Indented bullets are entries in a series.
// - content/storygraph.json, the ratings from The StoryGraph's library export,
//   written by scripts/import-storygraph.mjs. Ratings there go in quarter
//   stars rather than whole ones, so they win over Goodreads' ratings.
//
// - content/progress.md, the page I'm on in whatever I'm reading, kept by
//   hand. Goodreads used to supply this from its status updates, and since
//   December 2026 only shows those to a browser.
//
// A book on both lists takes its details from Goodreads. A book that is only
// on the old list still shows up, just without a cover or a Goodreads rating.
// The StoryGraph only adds ratings: it never changes which books there are or
// how far along each one is.

export type Status = "reading" | "paused" | "read" | "to-read" | "dnf";

/**
 * How far into a book I am: from content/progress.md where the book is in
 * it, or else from the last Goodreads status update the sync could read.
 */
export type Progress = {
  /** The page reached, of how many. Null when all there is is a percentage. */
  page: number | null;
  pages: number | null;
  percent: number;
  /** ISO date it was true on. Null for a page noted by hand with no date. */
  date: string | null;
  /** Where in content/progress.md, for a page noted there: nearer the top is more recent. */
  line?: number;
};

export type Book = {
  title: string;
  /** Whether the title was written in "quotes" (an essay or story) rather than _italics_. */
  quoted: boolean;
  /** e.g. "by Albert Camus" or "translated by Red Pine". */
  byline: string;
  series: string | null;
  status: Status;
  /**
   * Out of 5 stars: The StoryGraph's rating, in quarter stars, or else the
   * whole-star one from Goodreads.
   */
  rating: number | null;
  /** ISO date the book was finished, if Goodreads has one. */
  dateRead: string | null;
  dateAdded: string | null;
  pages: number | null;
  /** Null for a book with no status updates, and for any that's finished. */
  progress: Progress | null;
  cover: string | null;
  /** The book's Goodreads page. Null for books only on the old list. */
  url: string | null;
  /** Shelved as "owned" on Goodreads. */
  owned: boolean;
};

/** The copy that's owned: what Goodreads and Open Library know about it. */
export type Edition = {
  /** "Paperback", "Hardcover", "Mass Market Paperback"… */
  format: string | null;
  publisher: string | null;
  isbn: string | null;
  /** Whether Goodreads' readers file it under nonfiction. */
  nonfiction: boolean;
  /** In centimetres, where Open Library has the edition's size. */
  height: number | null;
  thickness: number | null;
  /**
   * Set by hand, to shelve the book with the classics, or keep it out of
   * them, whatever its year says.
   */
  classic?: boolean;
};

export type GoodreadsBook = {
  id: string;
  title: string;
  series: string | null;
  author: string;
  shelf: "currently-reading" | "read" | "to-read" | "did-not-finish";
  tags: string[];
  rating: number | null;
  dateRead: string | null;
  dateAdded: string | null;
  pages: number | null;
  /** When the book first came out, whichever edition this is. Before 1 is BC. */
  year: number | null;
  progress?: Progress;
  /** Only on books shelved as "owned". */
  edition?: Edition;
  cover: string | null;
  url: string;
};

type Snapshot = { profile: string; syncedAt: string; books: GoodreadsBook[] };

type StoryGraphBook = {
  title: string;
  author: string;
  /** 0.25–5 stars, in steps of a quarter. */
  rating: number;
};

type StoryGraphSnapshot = { profile: string; syncedAt: string; books: StoryGraphBook[] };

type ListBook = {
  title: string;
  quoted: boolean;
  byline: string;
  series: string | null;
  status: "read" | "reading" | "unread";
};

/** The title without accents, subtitle or edition notes, in lowercase. */
function plainTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/&/g, " and ")
    // Goodreads has "Buddha, Vol. 1" where The StoryGraph has "Volume 1".
    .replace(/\bvolume\b/g, "vol")
    .replace(/\(.*?\)/g, "")
    .split(":")[0]
    .trim()
    .replace(/,?\s+and other (essays|stories|writings)$/, "");
}

const squash = (title: string) =>
  title.replace(/^(the|a|an)\s+/, "").replace(/[^a-z0-9]/g, "");

/** Matches two editions of the same book, but keeps volumes of a series apart. */
export function editionKey(title: string): string {
  return squash(plainTitle(title));
}

/**
 * Matches an old-list entry to Goodreads, where the old list often names a
 * series or a work that Goodreads has by volume or by edition.
 */
function listKey(title: string): string {
  return squash(
    plainTitle(title)
      // "Eyeshield 21, Vol. 1" and "Planetes Omnibus, Volume 2" belong to the series.
      .replace(/,?\s*vol(ume)?\.?\s*(\d+|[ivx]+)$/, "")
      .replace(/\s+omnibus$/, "")
      // "The Gulag Archipelago 1918–1956" is "The Gulag Archipelago".
      .replace(/\s*\d{4}\s*[-–]\s*\d{4}$/, ""),
  );
}

/** The words of a name worth comparing: "by J.R.R. Tolkien" → ["jrr", "tolkien"]. */
function nameWords(byline: string): string[] {
  return byline
    .replace(/^.*?\bby\s+/, "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z\s]/g, "")
    .split(/\s+/)
    .filter((word) => word.length > 2 && word !== "and");
}

type Findable = { title: string; author: string; rating: number | null };

/**
 * Looks a book up in another site's list. Titles have to match the way two
 * Goodreads editions do; authors only have to share a name, since the sites
 * can spell or order names differently ("Liu Cixin", "Cixin Liu"). A list can
 * hold more than one edition of a book, so this finds them all, rated first.
 */
export function bookFinder<T extends Findable>(books: T[]) {
  const byTitle = new Map<string, T[]>();
  const ratedFirst = [...books].sort((a, b) => Number(!!b.rating) - Number(!!a.rating));
  for (const book of ratedFirst) {
    const key = editionKey(book.title);
    byTitle.set(key, [...(byTitle.get(key) ?? []), book]);
  }
  return (title: string, byline: string): T[] => {
    const names = new Set(nameWords(byline));
    const sameAuthor = (book: T) => nameWords(book.author).some((w) => names.has(w));
    return byTitle.get(editionKey(title))?.filter(sameAuthor) ?? [];
  };
}

function parseListEntry(raw: string): Omit<ListBook, "series"> {
  let text = raw.trim();
  let status: ListBook["status"] = "unread";
  if (text.startsWith("~~") && text.endsWith("~~")) {
    status = "read";
    text = text.slice(2, -2);
  } else if (text.startsWith("**") && text.endsWith("**")) {
    status = "reading";
    text = text.slice(2, -2);
  }

  const match = text.match(/^_(.+?)_(.*)$/) ?? text.match(/^"(.+?)"(.*)$/);
  if (!match) return { title: text, quoted: false, byline: "", status };
  return {
    title: match[1],
    quoted: text.startsWith('"'),
    byline: match[2].trim(),
    status,
  };
}

/** The old list, flattened: a series becomes its individual books. */
function readList(): ListBook[] {
  const source = fs.readFileSync(
    path.join(process.cwd(), "content", "reading.md"),
    "utf8",
  );

  const books: ListBook[] = [];
  let parent: (ListBook & { hasChildren: boolean }) | null = null;
  for (const line of source.split("\n")) {
    const item = line.match(/^(\s*)\*\s+(.+)/);
    if (!item) continue;
    const entry = parseListEntry(item[2]);
    if (item[1].length > 0 && parent) {
      parent.hasChildren = true;
      books.push({
        ...entry,
        byline: entry.byline || parent.byline.replace(/^series\s+/, ""),
        series: parent.title,
      });
    } else {
      parent = { ...entry, series: null, hasChildren: false };
      books.push(parent);
    }
  }
  // Drop series headings like "_Dune_ series by Frank Herbert"; their books are listed.
  return books.filter((b) => !("hasChildren" in b && b.hasChildren));
}

export function readSnapshot(): Snapshot {
  return JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "content", "goodreads.json"), "utf8"),
  );
}

/** Null until the first StoryGraph import. */
function readStoryGraph(): StoryGraphSnapshot | null {
  const file = path.join(process.cwd(), "content", "storygraph.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

type Noted = Pick<Progress, "page" | "pages" | "date"> & { percent: number | null; line: number };

/**
 * A day written by hand: "2026-12-27", "Dec 27, 2026" or just "Dec 27", which
 * is the latest one that isn't in the future.
 */
function parseDay(text: string, today: Date): string | null {
  const iso = (date: Date) =>
    [date.getFullYear(), date.getMonth() + 1, date.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const hasYear = /\b\d{4}\b/.test(text);
  const day = new Date(hasYear ? text : `${text} ${today.getFullYear()}`);
  if (Number.isNaN(day.getTime())) return null;
  if (!hasYear && day > today) day.setFullYear(day.getFullYear() - 1);
  return iso(day);
}

/**
 * The pages noted in content/progress.md, by book. One list item to a book:
 *
 *   - Infinite Jest: 601
 *   - Oblomov: 120 of 496 (Dec 27)
 *   - The Meaning of Anxiety: 30%
 *
 * Anything that isn't a list item is there to be read, not parsed, and an
 * item with nothing after the colon is a book waiting for its first page.
 */
export function readNotedProgress(): Map<string, Noted> {
  const file = path.join(process.cwd(), "content", "progress.md");
  const noted = new Map<string, Noted>();
  if (!fs.existsSync(file)) return noted;
  const today = new Date();
  fs.readFileSync(file, "utf8")
    .split("\n")
    .forEach((text, line) => {
      // The title runs to the last colon, so a subtitle can stay in it.
      const item = text.match(/^\s*[-*]\s+(.*):\s*([^:]*)$/);
      if (!item?.[2].trim()) return;
      const [, title, rest] = item;
      const when = rest.match(/\(([^)]*)\)\s*$/);
      const place = rest.replace(/\([^)]*\)\s*$/, "").replace(/,/g, "").trim();
      const paged = place.match(/^(?:p\.?\s*|page\s+)?(\d+)(?:\s*(?:of|\/)\s*(\d+))?$/i);
      const percent = place.match(/^(\d+(?:\.\d+)?)\s*%$/);
      const date = when ? parseDay(when[1].trim(), today) : null;
      if ((!paged && !percent) || (when && !date)) {
        console.warn(`content/progress.md, line ${line + 1}: can't read "${rest.trim()}"`);
        return;
      }
      noted.set(editionKey(title), {
        page: paged ? Number(paged[1]) : null,
        pages: paged?.[2] ? Number(paged[2]) : null,
        percent: percent ? Math.round(Number(percent[1])) : null,
        date,
        line,
      });
    });
  return noted;
}

/**
 * How far into a book I am. A page noted by hand wins over what Goodreads
 * last said, unless it's the same page, when Goodreads' date for it stands.
 */
export function progressOf(
  book: Pick<GoodreadsBook, "title" | "pages" | "progress">,
  noted: Map<string, Noted>,
): Progress | null {
  const known = book.progress ?? null;
  const note = noted.get(editionKey(book.title));
  if (!note) return known;
  const pages = note.pages ?? known?.pages ?? book.pages;
  const percent =
    note.percent ?? (note.page != null && pages ? Math.round((100 * note.page) / pages) : null);
  // A page with no page count to measure it against says nothing.
  if (percent == null) return known;
  const same = note.page != null ? known?.page === note.page : known?.percent === percent;
  if (known && same && !note.date) return known;
  return {
    page: note.page,
    pages: note.page != null ? pages : null,
    percent: Math.min(percent, 100),
    date: note.date,
    line: note.line,
  };
}

const shelfStatus = (book: GoodreadsBook): Status =>
  book.shelf === "currently-reading"
    ? book.tags.includes("paused")
      ? "paused"
      : "reading"
    : book.shelf === "read"
      ? "read"
      : book.shelf === "did-not-finish"
        ? "dnf"
        : "to-read";

// When Goodreads lists the same book twice (different editions), keep the one
// furthest along.
const progress: Record<Status, number> = {
  "to-read": 0,
  dnf: 1,
  paused: 2,
  reading: 3,
  read: 4,
};

/**
 * Of two editions of a book, whether `a` is the one to show: the one furthest
 * along, or of two as far along as each other, the one with a date read or a
 * rating, or else the one that's owned, which is the copy on the shelf.
 */
const better = (a: Book, b: Book) =>
  (progress[a.status] - progress[b.status] ||
    Number(!!a.dateRead) - Number(!!b.dateRead) ||
    Number(!!a.rating) - Number(!!b.rating) ||
    Number(a.owned) - Number(b.owned)) > 0;

export type Library = {
  books: Book[];
  profile: string;
  syncedAt: string;
  /** Where the finer ratings come from, once there's been a StoryGraph import. */
  storygraph: { profile: string; syncedAt: string } | null;
};

export function getLibrary(): Library {
  const snapshot = readSnapshot();
  const noted = readNotedProgress();
  const byKey = new Map<string, Book>();

  for (const gr of snapshot.books) {
    const key = editionKey(gr.title);
    const book: Book = {
      title: gr.title,
      quoted: false,
      byline: `by ${gr.author}`,
      series: gr.series,
      status: shelfStatus(gr),
      rating: gr.rating,
      dateRead: gr.dateRead,
      dateAdded: gr.dateAdded,
      pages: gr.pages,
      // Only a book that's under way is any distance in.
      progress: gr.shelf === "currently-reading" ? progressOf(gr, noted) : null,
      cover: gr.cover,
      url: gr.url,
      owned: gr.tags.includes("owned"),
    };
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, book);
    } else {
      const [kept, other] = better(book, existing) ? [book, existing] : [existing, book];
      // Owning either copy is owning the book.
      kept.owned ||= other.owned;
      byKey.set(key, kept);
    }
  }

  const byListKey = new Map<string, Book[]>();
  for (const book of byKey.values()) {
    const key = listKey(book.title);
    byListKey.set(key, [...(byListKey.get(key) ?? []), book]);
  }

  for (const item of readList()) {
    const key = listKey(item.title);
    const matches = byListKey.get(key);
    if (matches) {
      // Once read, always read, even if Goodreads has it back on to-read.
      for (const match of matches) {
        if (item.status === "read" && match.status === "to-read") match.status = "read";
      }
      continue;
    }
    byKey.set(`list:${key}`, {
      title: item.title,
      quoted: item.quoted,
      byline: item.byline,
      series: item.series,
      // "Currently reading" on the old list dates from 2023; Goodreads tracks
      // what's actually on the go now.
      status: item.status === "read" ? "read" : "to-read",
      rating: null,
      dateRead: null,
      dateAdded: null,
      pages: null,
      progress: null,
      cover: null,
      url: null,
      owned: false,
    });
  }

  const books = [...byKey.values()];
  const storygraph = readStoryGraph();
  if (storygraph) {
    const find = bookFinder(storygraph.books);
    for (const book of books) {
      // Stars on the to-read list would be odd, whatever The StoryGraph says.
      if (book.status === "to-read") continue;
      const rating = find(book.title, book.byline)[0]?.rating;
      if (rating) book.rating = rating;
    }
  }

  return {
    books,
    profile: snapshot.profile,
    syncedAt: snapshot.syncedAt,
    storygraph: storygraph && { profile: storygraph.profile, syncedAt: storygraph.syncedAt },
  };
}

// Names that don't sort by their last word: family name first, surnames of
// more than one word, and people known by a single name.
const sortNames: Record<string, string> = {
  "Augustine of Hippo": "augustine",
  "Bessel van der Kolk": "van der kolk",
  "Gabriel García Márquez": "garcia marquez",
  "Giuseppe Tomasi di Lampedusa": "tomasi di lampedusa",
  "Han Kang": "han kang",
  "Hu Anyan": "hu anyan",
  "Johann Wolfgang von Goethe": "goethe",
  "Lao Tzu": "lao tzu",
  "Liu Cixin": "liu cixin",
  "Madame de La Fayette": "la fayette",
  "Marcus Aurelius": "marcus aurelius",
  "Mario Vargas Llosa": "vargas llosa",
  "Quintus Curtius Rufus": "curtius rufus",
  "Robert van Gulik": "van gulik",
  "Sun Tzu": "sun tzu",
  "Thich Nhat Hanh": "nhat hanh",
  "Ursula K. Le Guin": "le guin",
};

/** The name to sort a byline by: "by Ursula K. Le Guin" → "le guin". */
export function authorSortKey(byline: string): string {
  const name = byline
    .replace(/^.*?\bby\s+/, "")
    .split(/,| and /)[0]
    .replace(/\s+/g, " ")
    .replace(/\s(M\.D\.?|Jr\.?|Sr\.?)$/, "")
    .trim();
  return (sortNames[name] ?? name.split(" ").at(-1) ?? "").toLowerCase();
}
