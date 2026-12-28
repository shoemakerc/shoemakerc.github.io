// Pulls Chris's Goodreads shelves into content/goodreads.json.
//
// Goodreads closed its API in 2020 and retired the shelf RSS feeds in October
// 2026, and its shelf pages now ask for a sign-in. What a public profile still
// serves is the embeddable "grid widget": up to 200 covers from one shelf, in
// whichever order you ask for, each linking to its review. This script pieces
// the shelves back together from that, on top of the last snapshot:
//
// - Which shelf and tags a book has come from which widgets it shows up in.
// - Author, pages and year aren't in the widget, so a book that's new to the
//   shelves gets them from its own Goodreads page. Known books keep theirs.
// - Ratings and dates read aren't in the widget either, but it will sort by
//   them. A newly finished book that sorts ahead of every dated one was
//   finished since the last sync, so it gets today's date, and a book that
//   sorts between two with the same rating has that rating too.
//
// - How far along a book is comes from the public list of status updates
//   ("is on page 17 of 256 of Meditations"), which names the book each is for.
//
// - A book shelved as "owned" also gets its edition looked up, once: the format,
//   publisher and whether Goodreads' readers file it under nonfiction, from its
//   Goodreads page, and its height and thickness from Open Library, where
//   that has them for the ISBN. The bookcase page draws the book from those.
//   An edition can also carry `classic`, set by hand, to shelve a book with
//   the classics or keep it out of them whatever its year says.
//
// - A book whose Goodreads cover won't load gets Open Library's cover of the
//   same edition instead, where it's owned (so its ISBN is known) and Open
//   Library has one. The pages show a title in type for a book with neither.
//
// Since December 2026 Goodreads asks for a browser check before it shows a
// script the profile page (where the shelf counts came from) or the status
// updates. The sync doesn't try to pass for a browser: it goes by the widgets
// alone, which is enough for everything but a shelf of more than about 400
// books, where it can add books and move them but can't tell that one has
// gone, and it leaves each book's progress as it last knew it.
//
// What it can't see: a book with no cover on Goodreads (the widget leaves
// those out, so one the snapshot has stays as it is, and one it doesn't have
// is only ever counted, in `uncovered`), a changed rating on a
// book that already had one, and the real date for a book finished days ago.
// Dates, ratings and editions in the snapshot are only ever filled in, never
// replaced, so correcting one by hand in content/goodreads.json sticks.
//
// Runs daily from .github/workflows/sync-goodreads.yml; `npm run sync:goodreads`
// does the same locally.

import fs from "node:fs";
import path from "node:path";

const USER_ID = "166556608";
const SHELVES = ["currently-reading", "read", "to-read", "did-not-finish"];
const OUT = path.join(process.cwd(), "content", "goodreads.json");
const PROFILE = `https://www.goodreads.com/user/show/${USER_ID}`;
const WIDGET = `https://www.goodreads.com/review/grid_widget/${USER_ID}`;
/** The most books the widget returns, whatever num_books says. It has no pages. */
const WIDGET_MAX = 200;
/** How far short of full a widget has to be before it's taken to hold a whole shelf. */
const WIDGET_SLACK = 5;
/** Orders to ask for, first to last and last to first, to reach all of a shelf longer than that. */
const SORTS = ["date_added", "title", "author", "date_pub", "num_pages", "avg_rating"];

const STATUSES = `https://www.goodreads.com/user_status/list/${USER_ID}`;
const MAX_STATUS_PAGES = 30;

const started = Date.now();
const today = new Date(started).toISOString().slice(0, 10);

/** "Dune Messiah (Dune, #2)" → { title: "Dune Messiah", series: "Dune", seriesNumber: "2" } */
function splitSeries(full) {
  const m = full.match(/^(.*?)\s*\(([^()]+?),?\s*#([\d.]+)\)$/);
  return m
    ? { title: m[1], series: m[2], seriesNumber: m[3] }
    : { title: full, series: null, seriesNumber: null };
}

/**
 * Cover URLs to try, best first: a 300px-tall version (much lighter than the
 * full-size image), then the full-size one. The widget links to a thumbnail,
 * …/23995368._SY75_.jpg or …/50130878._SX50_SY75_.jpg, so its size comes off.
 */
function coverCandidates(url) {
  if (!url || url.includes("/nophoto/")) return [];
  const full = url.replace(/\._(?:[A-Z]{2}\d+_)+(?=\.\w+$)/, "");
  return [full.replace(/(\.\w+)$/, "._SY300_$1"), full];
}

/**
 * The text at a URL. Goodreads answers the odd request with a 503, or with
 * nothing at all, so this tries a few times. Some of its pages it now only
 * shows to a browser: a script gets an empty 202 and a header asking for a
 * check it can't do, and shouldn't try to get around. That, like a 404, is
 * null when the page is `optional` and an error when the sync can't do
 * without it.
 */
async function get(url, { optional = false, agent = "shoemakerc.github.io reading sync" } = {}) {
  for (let attempt = 1; ; attempt++) {
    // A sync is a couple of dozen requests; no need to send them all at once.
    await new Promise((resolve) => setTimeout(resolve, 500 * attempt ** 2));
    const res = await fetch(url, { headers: { "User-Agent": agent } }).catch(() => null);
    const text = res?.ok ? await res.text().catch(() => "") : "";
    if (text) return text;
    const browsersOnly = res?.status === 202 && res.headers.has("x-amzn-waf-action");
    if (optional && (browsersOnly || res?.status === 404)) return null;
    if (browsersOnly) throw new Error(`${url} → Goodreads only shows this to a browser now`);
    const passing = !res || res.ok || res.status === 429 || res.status >= 500;
    if (!passing || attempt === 4) {
      throw new Error(`${url} → ${!res ? "no response" : res.ok ? "an empty page" : `HTTP ${res.status}`}`);
    }
  }
}

/**
 * How many books the profile page says each shelf and each tag holds, or null
 * now that Goodreads keeps that page for browsers.
 */
async function fetchCounts() {
  const html = await get(PROFILE, { optional: true });
  if (html == null) return null;
  const counts = { shelf: new Map(), tag: new Map() };
  const link = new RegExp(`/review/list/${USER_ID}\\?(shelf|tag)=([^"]+)">[^<(]*\\(([\\d,]+)\\)`, "g");
  for (const [, kind, name, count] of html.matchAll(link)) {
    counts[kind].set(decodeURIComponent(name), Number(count.replace(/,/g, "")));
  }
  for (const shelf of SHELVES) {
    if (!counts.shelf.has(shelf)) throw new Error(`No "${shelf}" shelf on ${PROFILE}`);
  }
  return counts;
}

/** One widget's worth of a shelf (or tag), in the order asked for. */
async function fetchWidget(shelf, sort, order) {
  // Goodreads keeps each widget it has made for hours, by its exact address,
  // and would hand a daily sync the same stale shelf. The time makes it new.
  const url = `${WIDGET}?shelf=${encodeURIComponent(shelf)}&num_books=${WIDGET_MAX}&sort=${sort}&order=${order}&at=${started}`;
  const js = await get(url);
  if (!js.includes("widget_code")) throw new Error(`${url} did not return a widget`);
  // The widget arrives as HTML inside a JavaScript string.
  const html = js.replace(/\\(.)/g, (_, c) => (c === "n" ? "\n" : c));
  const book = /gr_grid_book_container"><a [^>]*\/review\/show\/(\d+)[^>]*><img [^>]*src="([^"]+)"/g;
  const entries = [];
  for (const [, reviewId, image] of html.matchAll(book)) {
    // Goodreads names a cover after its book: …/books/1644068428l/23995368._SY75_.jpg
    const id = image.match(/\/(\d+)\.[^/]*$/)?.[1];
    if (id) entries.push({ reviewId, id, image });
    else console.warn(`  Skipping review ${reviewId}: no book id in ${image}`);
  }
  return entries;
}

/** Where the stand-in covers come from, for books Goodreads has none for. */
const SPARE_COVERS = "https://covers.openlibrary.org/";

// Whether Goodreads has a cover for the book, which is what decides whether
// the widget shows it. One of our own, or Open Library's, doesn't count.
const hasCover = (book) => /^https?:/.test(book.cover ?? "") && !book.cover.startsWith(SPARE_COVERS);

/**
 * Every book the widget will show from a shelf (or tag) that the profile says
 * holds `count` books. `known` are the books the last snapshot had there, some
 * of which the widget leaves out for having no cover. `orders` are the sorts
 * to always fetch, newest first.
 */
async function fetchShelf(shelf, count, known, orders = ["date_added"]) {
  const seen = new Map();
  const seenIds = new Set();
  const lists = new Map();
  const shown = (book) => seenIds.has(book.id) || seen.has(book.reviewId);
  const hidden = () => known.filter((book) => !hasCover(book) && !shown(book)).length;
  const add = async (sort, order) => {
    const key = `${sort}:${order}`;
    if (lists.has(key)) return;
    const list = await fetchWidget(shelf, sort, order);
    lists.set(key, list);
    for (const entry of list) {
      seen.set(entry.reviewId, entry);
      seenIds.add(entry.id);
    }
  };
  for (const sort of orders) await add(sort, "d");
  // Without a count to go by, a widget that comes back well short of full has
  // the whole shelf in it. The books it leaves out for having no cover count
  // towards its 200, so allow for those.
  const room = hidden() + (uncovered[shelf] ?? 0) + WIDGET_SLACK;
  const long = count != null ? count > WIDGET_MAX : lists.get(`${orders[0]}:d`).length + room >= WIDGET_MAX;
  // A shelf up to two widgets long is all there once the titles read forwards
  // and the titles read backwards meet in the middle. Titles rarely tie, and a
  // few books in common rule out a tie at the join.
  const meets = () => {
    const forwards = new Set(lists.get("title:a")?.map((entry) => entry.reviewId));
    const both = lists.get("title:d")?.filter((entry) => forwards.has(entry.reviewId)) ?? [];
    return both.length >= WIDGET_SLACK;
  };
  if (long) {
    for (const sort of count != null ? [...orders, ...SORTS] : ["title", ...orders, ...SORTS]) {
      for (const order of ["a", "d"]) {
        const enough = count != null ? seen.size + hidden() + (uncovered[shelf] ?? 0) >= count : meets();
        if (!enough) await add(sort, order);
      }
    }
  }
  if (count > 0 && seen.size === 0 && hidden() < count) {
    // An empty widget for a shelf with books on it means something broke.
    throw new Error(`The widget shows nothing on "${shelf}"; refusing to overwrite the snapshot.`);
  }
  // What Goodreads counts here beyond the books shown and the known ones
  // without a cover: books with no cover that the snapshot has never had.
  const short = count == null ? null : count - seen.size - hidden();
  // A shelf that fits in one widget came back whole, whatever the count says:
  // a book it doesn't show isn't there, or has no cover. A longer shelf is
  // pieced together from several, and is whole only if the count bears it
  // out, or with no count, if it's short enough for two widgets to span.
  let complete = count != null ? count <= WIDGET_MAX || short === (uncovered[shelf] ?? 0) : !long || meets();
  // With no count to contradict it, a widget that has lost most of a shelf
  // overnight is likelier a bad answer than a clear-out, and isn't believed.
  const before = known.filter(hasCover).length;
  if (count == null && seen.size < before / 2) complete = false;
  // On a longer shelf a shortfall could as well be a known book the widgets
  // missed, so it only counts as coverless books when no known book is missing.
  const missing = known.some((book) => hasCover(book) && !shown(book));
  if (count != null && (count <= WIDGET_MAX || !missing)) {
    if (short > 0) uncovered[shelf] = short;
    else delete uncovered[shelf];
  }
  console.log(
    `${shelf}: ${seen.size}` +
      (hidden() ? `, and ${hidden()} without a cover` : "") +
      (uncovered[shelf] ? `, and ${uncovered[shelf]} more that Goodreads counts but doesn't show` : ""),
  );
  if (!complete) {
    console.warn(
      count != null
        ? `  Goodreads counts ${count}. Books the widget doesn't show stay as they were.`
        : `  Too much to be sure of seeing whole without Goodreads' count. Books the widget doesn't show stay as they were.`,
    );
  }
  return { seen, lists, complete };
}

const bookPages = new Map();

/** The details the widget leaves out, from the book's own page. */
async function fetchBook(id) {
  if (bookPages.has(id)) return bookPages.get(id);
  const url = `https://www.goodreads.com/book/show/${id}`;
  const html = await get(url);
  const data = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  const state = data && JSON.parse(data[1]).props?.pageProps?.apolloState;
  const book =
    state && Object.values(state).find((v) => v.__typename === "Book" && String(v.legacyId) === id);
  if (!book?.title) throw new Error(`Couldn't read the book details on ${url}`);
  const author = state[book.primaryContributorEdge?.node?.__ref]?.name;
  // The work's date is the first publication; the book's is this edition's.
  const published = state[book.work?.__ref]?.details?.publicationTime ?? book.details?.publicationTime;
  // A year before 1 is BC: the Odyssey's is -800.
  const year = published == null ? null : new Date(published).getUTCFullYear();
  const pages = Number(book.details?.numPages);
  const genres = (book.bookGenres ?? []).map((g) => g.genre?.name);
  const details = {
    ...splitSeries((book.titleComplete ?? book.title).trim()),
    author: (author ?? "").trim(),
    pages: pages > 0 ? pages : null,
    year,
    edition: {
      format: book.details?.format ?? null,
      publisher: book.details?.publisher?.trim() || null,
      isbn: book.details?.isbn13 ?? book.details?.isbn ?? null,
      // The genres are what readers shelve the book under, most used first.
      nonfiction: genres.includes("Nonfiction"),
    },
  };
  bookPages.set(id, details);
  return details;
}

/**
 * A book's height and thickness in centimetres, from Open Library's record of
 * the edition with this ISBN: "8.1 x 5.4 x 1.4 inches". Null where it has no
 * record or no size, which is most of the time.
 */
async function fetchSize(isbn) {
  const json = await get(`https://openlibrary.org/isbn/${isbn}.json`, { optional: true, agent: "reading-sync" });
  const text = json && JSON.parse(json).physical_dimensions;
  const numbers = (text?.match(/\d+(\.\d+)?/g) ?? []).map(Number).sort((a, b) => b - a);
  if (numbers.length < 2 || numbers.length > 3) return null;
  const perUnit = /cent|cm/i.test(text) ? 1 : /mm|milli/i.test(text) ? 0.1 : 2.54;
  const cm = (n) => Math.round(n * perUnit * 10) / 10;
  // Whichever way round they're given, a book is taller than it is wide, and
  // wider than it is thick.
  const height = cm(numbers[0]);
  const thick = numbers.length === 3 ? numbers[2] : null;
  // A thickness of exactly an inch or two has been rounded past any use.
  const thickness = thick && !(perUnit === 2.54 && Number.isInteger(thick)) ? cm(thick) : null;
  if (height < 10 || height > 40) return null;
  return { height, thickness: thickness >= 0.3 && thickness <= 12 ? thickness : null };
}

/**
 * Open Library's cover for the edition with this ISBN, or null where it has
 * none: the stand-in for a book whose Goodreads cover is missing or won't
 * load. Only an owned book has had its ISBN looked up.
 */
async function fetchSpareCover(isbn) {
  if (!isbn) return null;
  const url = `${SPARE_COVERS}b/isbn/${isbn}-L.jpg`;
  // Asked plainly, Open Library answers for a cover it doesn't have with a
  // blank image. This way it's a 404.
  const res = await fetch(`${url}?default=false`, { headers: { "User-Agent": "reading-sync" } }).catch(() => null);
  return res?.ok ? url : null;
}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The day of a status update. Goodreads dates one "Nov 17, 2026 07:41PM"
 * once it's a day or two old, and until then says how long ago it was:
 * "22 hours, 22 min ago".
 */
function statusDate(when) {
  const [, month, day, year] = when.match(/^(\w{3}) (\d{1,2}), (\d{4})/) ?? [];
  if (months.includes(month)) {
    return `${year}-${String(months.indexOf(month) + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
  }
  const ago = (unit) => Number(when.match(new RegExp(`(\\d+) ${unit}`))?.[1] ?? 0);
  const minutes = ago("day") * 24 * 60 + ago("hour") * 60 + ago("min");
  return new Date(started - minutes * 60_000).toISOString().slice(0, 10);
}

/**
 * The latest status update for each book it can find, by book id: the page
 * (or just the percentage, for an update made that way) and the day. Updates
 * come newest first, 30 to a page, and nothing older than `since` is new, so
 * a daily sync reads one page. The first one reads them all.
 */
async function fetchProgress(since) {
  const progress = new Map();
  for (let page = 1; page <= MAX_STATUS_PAGES; page++) {
    const html = await get(`${STATUSES}?page=${page}&at=${started}`, { optional: true });
    if (html == null) {
      console.warn("Goodreads keeps the status updates for browsers, so how far along each book is stays as it was.");
      break;
    }
    let oldest = null;
    // One update at a time, so that a line missing from one can't borrow the next one's.
    for (const update of html.split('id="user_status_').slice(1)) {
      const header = update.match(/user_status_header">([\s\S]*?)<\/span>/)?.[1];
      const when = update.match(/\/user_status\/show\/\d+">([^<]+)</)?.[1];
      if (!header || !when) continue;
      const date = statusDate(when.trim());
      oldest = date;
      const id = header.match(/\/book\/show\/(\d+)/)?.[1];
      const paged = header.match(/is on page ([\d,]+) of ([\d,]+) of/);
      const [at, pages] = paged ? paged.slice(1).map((n) => Number(n.replace(/,/g, ""))) : [null, null];
      const percent = paged ? (100 * at) / pages : Number(header.match(/is (\d+)% done with/)?.[1]);
      if (!id || progress.has(id) || !Number.isFinite(percent)) continue;
      progress.set(id, { page: at, pages, percent: Math.round(Math.min(percent, 100)), date });
    }
    if (!oldest || (since && oldest < since)) break;
  }
  return progress;
}

const previous = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : null;
const previousBooks = previous?.books ?? [];
const byReview = new Map(previousBooks.filter((b) => b.reviewId).map((b) => [b.reviewId, b]));
const byId = new Map(previousBooks.map((b) => [b.id, b]));
// A review keeps its id when the book is switched to another edition; the
// book's own id is the fallback for snapshots from before reviews were recorded.
const previousOf = (entry) => byReview.get(entry.reviewId) ?? byId.get(entry.id);
// How many books Goodreads counts on each shelf that it has never shown: ones
// with no cover, added since the feeds went. Carried from sync to sync, since
// a shelf too long for one widget is checked against its count.
const uncovered = { ...previous?.uncovered };

const counts = await fetchCounts();
if (!counts) {
  console.warn("Goodreads keeps the profile page for browsers, so there are no shelf counts: going by the widgets alone.");
}

const shelves = new Map();
for (const shelf of SHELVES) {
  const orders = shelf === "read" ? ["date_read", "rating"] : ["date_added"];
  const known = previousBooks.filter((b) => b.shelf === shelf);
  shelves.set(shelf, await fetchShelf(shelf, counts?.shelf.get(shelf), known, orders));
}
if (shelves.get("read").seen.size === 0) {
  // A public profile always has read books; an empty result means something broke.
  throw new Error("No read books came back; refusing to overwrite the snapshot.");
}

// Without the profile's list of them, the tags are the ones already in use.
const tagNames = [...new Set([...(counts?.tag.keys() ?? []), ...previousBooks.flatMap((b) => b.tags)])];
const tags = new Map();
for (const tag of tagNames) {
  const known = previousBooks.filter((b) => b.tags.includes(tag));
  tags.set(tag, await fetchShelf(tag, counts?.tag.get(tag), known));
}

const byNewId = new Map();
const matched = new Set();
// Books now in another edition, and the edition each was in before.
const switched = new Map();
for (const shelf of SHELVES) {
  for (const entry of shelves.get(shelf).seen.values()) {
    if (byNewId.has(entry.id)) continue;
    const prev = previousOf(entry);
    if (prev) matched.add(prev.id);
    // A book that's new here, or now in another edition, needs looking up.
    const same = prev?.id === entry.id;
    let details = prev;
    if (!same) {
      try {
        details = await fetchBook(entry.id);
      } catch (error) {
        // Goodreads turns the odd request away, and one book it won't describe
        // today isn't worth the whole sync. A new book waits for the next one;
        // a book in a new edition stays in its old one until then.
        console.warn(`  Leaving ${prev?.title ?? `book ${entry.id}`} for the next sync: ${error.message}`);
        if (prev) byNewId.set(prev.id, prev);
        continue;
      }
    }
    if (prev?.edition && !same) switched.set(entry.id, prev.edition);
    // A tag whose widget came back short can add to a book's tags but not take away.
    const tagged = tagNames.filter(
      (tag) =>
        tags.get(tag).seen.has(entry.reviewId) || (!tags.get(tag).complete && prev?.tags.includes(tag)),
    );
    const sameTags = prev?.tags.length === tagged.length && tagged.every((tag) => prev.tags.includes(tag));
    byNewId.set(entry.id, {
      id: entry.id,
      reviewId: entry.reviewId,
      title: details.title,
      series: details.series,
      seriesNumber: details.seriesNumber,
      author: details.author,
      shelf,
      tags: sameTags ? prev.tags : tagged,
      rating: prev?.rating ?? null,
      dateRead: prev?.dateRead ?? null,
      dateAdded: prev?.dateAdded ?? today,
      pages: details.pages,
      year: details.year,
      cover: coverCandidates(entry.image),
      url: `https://www.goodreads.com/book/show/${entry.id}`,
      ...(prev?.progress && { progress: prev.progress }),
      ...(same && prev.edition && { edition: prev.edition }),
    });
    if (!prev) console.log(`  New on ${shelf}: ${details.title}`);
    else if (prev.shelf !== shelf) console.log(`  ${prev.shelf} → ${shelf}: ${details.title}`);
  }
}

// Known books that no widget showed: left out for having no cover, or off the shelves.
for (const book of previousBooks) {
  if (matched.has(book.id)) continue;
  if (hasCover(book) && shelves.get(book.shelf).complete) {
    console.log(`  No longer on ${book.shelf}: ${book.title}`);
  } else {
    byNewId.set(book.id, book);
  }
}

/** The nearest values before and after `index`, skipping books that don't have one. */
function neighbors(list, index, valueOf) {
  const nearest = (step) => {
    for (let i = index + step; i >= 0 && i < list.length; i += step) {
      const value = valueOf(list[i]);
      if (value != null) return value;
    }
    return null;
  };
  return [nearest(-1), nearest(1)];
}

// Fill in what the read shelf's sort orders give away, going by the books
// that were already on it, whose dates and ratings are known.
const read = shelves.get("read");
const knownRead = (entry, key) => {
  const prev = previousOf(entry);
  return prev?.shelf === "read" ? prev[key] : null;
};
for (const entry of read.seen.values()) {
  const book = byNewId.get(entry.id);
  // One that couldn't be looked up this time.
  if (!book) continue;
  const place = (list) => list?.findIndex((e) => e.reviewId === entry.reviewId) ?? -1;

  if (!book.dateRead && previousOf(entry)?.shelf !== "read") {
    const newestFirst = read.lists.get("date_read:d");
    const at = place(newestFirst);
    const [newer, older] = at < 0 ? [] : neighbors(newestFirst, at, (e) => knownRead(e, "dateRead"));
    // Newer than every dated book: finished since the last sync. Between two
    // from the same year: the earlier of them is close enough for a page that
    // groups by year. With no dated book after it, it has no date on Goodreads.
    if (older && !newer) book.dateRead = today;
    else if (older && newer.slice(0, 4) === older.slice(0, 4)) book.dateRead = older;
    if (book.dateRead) console.log(`  Finished ${book.dateRead}: ${book.title}`);
  }

  if (book.rating == null) {
    for (const key of ["rating:d", "rating:a"]) {
      const list = read.lists.get(key);
      const at = place(list);
      const [before, after] = at < 0 ? [] : neighbors(list, at, (e) => knownRead(e, "rating"));
      if (before != null && before === after) book.rating = before;
    }
    if (book.rating) console.log(`  Rated ${book.rating}: ${book.title}`);
  }
}

const books = [...byNewId.values()].sort((a, b) => Number(a.id) - Number(b.id));

// How far along the unfinished books are. A finished one has no use for it.
const lastUpdate = previousBooks.reduce((latest, b) => (b.progress?.date > latest ? b.progress.date : latest), "");
const progress = await fetchProgress(lastUpdate);
for (const book of books) {
  if (progress.has(book.id)) book.progress = progress.get(book.id);
  if (book.shelf === "read") delete book.progress;
}
console.log(`progress: ${books.filter((b) => b.progress).length} books`);

// The edition of each book that's owned, for the bookcase page. One that
// can't be looked up today is left for the next sync to try.
for (const book of books) {
  if (!book.tags.includes("owned")) {
    delete book.edition;
    continue;
  }
  if (book.edition) continue;
  try {
    const { edition } = await fetchBook(book.id);
    const size = edition.isbn ? await fetchSize(edition.isbn) : null;
    // Another edition of a book is still the same kind of book, so how the
    // last one was filed carries over, corrections by hand included.
    const was = switched.get(book.id);
    book.edition = {
      ...edition,
      ...(was && { nonfiction: was.nonfiction }),
      height: size?.height ?? null,
      thickness: size?.thickness ?? null,
      ...(was?.classic != null && { classic: was.classic }),
    };
    console.log(`  Edition: ${book.title} (${edition.format ?? "format unknown"}${size ? `, ${size.height} cm` : ""})`);
  } catch (error) {
    console.warn(`  No edition yet for ${book.title}: ${error.message}`);
  }
}
console.log(`editions: ${books.filter((b) => b.edition).length} owned books`);

// Some resized covers 403, so check each one that's new since the last sync.
// A cover saved as public/covers/<Goodreads id>.jpg replaces Goodreads' own,
// for books whose Goodreads cover is missing or broken.
for (const book of books) {
  const local = `/covers/${book.id}.jpg`;
  if (fs.existsSync(path.join(process.cwd(), "public", local))) {
    book.cover = local;
    continue;
  }
  // A book the widgets didn't show keeps the cover it had.
  if (!Array.isArray(book.cover)) {
    book.cover ??= await fetchSpareCover(book.edition?.isbn);
    continue;
  }
  const candidates = book.cover;
  const known = byId.get(book.id)?.cover;
  if (known && candidates.includes(known)) {
    book.cover = known;
    continue;
  }
  book.cover = null;
  for (const url of candidates) {
    const res = await fetch(url, { method: "HEAD" }).catch(() => null);
    if (res?.ok) {
      book.cover = url;
      break;
    }
  }
  book.cover ??= await fetchSpareCover(book.edition?.isbn);
  if (book.cover && !candidates.includes(book.cover)) console.log(`  Cover from Open Library: ${book.title}`);
}
const unshown = Object.fromEntries(Object.entries(uncovered).sort());
const alike = (a, b) => JSON.stringify(a) === JSON.stringify(b);
if (previous && alike(previous.books, books) && alike(previous.uncovered ?? {}, unshown)) {
  console.log("No changes.");
} else {
  const snapshot = {
    profile: PROFILE,
    syncedAt: new Date().toISOString(),
    ...(Object.keys(unshown).length > 0 && { uncovered: unshown }),
    books,
  };
  fs.writeFileSync(OUT, JSON.stringify(snapshot, null, 2) + "\n");
  console.log(`Wrote ${books.length} books to ${path.relative(process.cwd(), OUT)}.`);
}
