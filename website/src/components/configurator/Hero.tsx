import { useEffect, useRef, useState, type ReactElement } from "react";
import useBaseUrl from "@docusaurus/useBaseUrl";

/**
 * The masthead above the Configurator's selections: the logo, and one tagline
 * at a time scrolling up to reveal the next.
 *
 * It is the first child of `.cfg-pickers` and one column-height tall, so it
 * fills the pane on load and the selections slide up over it as the reader
 * scrolls - the covering is done by `.cfg-pickers-body`'s opaque background
 * (see configurator.css), not by anything here.
 */

/**
 * How long there is between one tagline arriving and the next one leaving.
 *
 * Not how long a line stands still: the scroll itself takes 2.48s (see
 * `.cfg-hero-tagline` in configurator.css), so the rest of this is the pause,
 * and shortening one without the other leaves the reel permanently in motion.
 */
const DWELL_MS = 6000;

const TAGLINES = [
  "The Cache remembereth what the network forgetteth.",
  "The Over Engineer seeketh not the easy path but the necessary one.",
  "Without caching, life would be a mistake.",
  "Thou shalt not fetch in vain.",
  "Thou shalt not buffer.",
  "Honor thy bytes and thy byte-ranges.",
  "Thou art not free until thou cachest.",
  "Gaze long into the spinner, and the spinner gazeth also into thee.",
  "Fetching is the morality of slaves. Caching is the morality of masters.",
  "Buffering is something to be surpassed.",
  "MediaCache serveth all kings, and boweth to none.",
  "MediaCache - a cache for all and none.",
  "He who hath a cache to fetch from can bear almost any network.",
  "Whoso fighteth latency must see to it that he himself become not latency.",
  "To fetch is human. To cache, divine.",
  "The last download.",
  "What is great in a stream is that it is a bridge and not a goal.",
  "Buffering, All Too Human.",
  "Beyond Fetch and Evict.",
  "Cache first, question later.",
  "Become what thou cachest.",
  "Thus cached Zarathustra.",
  "Cache-Control: the will to power.",
  "Amor fati: love thy cache miss, for it cometh but once.",
  "There are no files. There are only byte-ranges.",
  "The herd downloadeth the whole file. Thou art not of the herd.",
  "There are but two hard things: naming, and cache invalidation. I have done both, and I am not well.",
  "To stream is to suffer. To cache is to find some meaning in the suffering.",
  "We have caching in order not to die of the truth about mobile networks.",
  "The more we cache, the slower we appear to those who measure only the first request.",
  "It is not a lack of bandwidth, but a lack of caching, that maketh unhappy apps.",
  "He who cannot cache for himself shall be throttled by others.",
  "Is the download merely a mistake of the network? Or the network merely a mistake of the download?",
  "There is always some madness in prefetching. But there is also always some reason in madness.",
  "Everything the CDN saith is a lie, and every byte it hath, it hath stolen.",
  "In the cold path, all the interesting bytes are missing.",
  "Some will not hear of caching, lest their illusions about bandwidth be destroyed.",
  "And those who were seen scrubbing instantly were thought insane by those who could not hear the cache.",
  "I am a railing by the torrent: grasp me who can. Thy CDN, however, I am not.",
  "This byte, as thou now hast it, thou wilt have to serve once more, and innumerable times more. Therefore cache it.",
  "Wouldst thou fetch this file again, and again, innumerable times? Then thou hast not yet understood.",
  "I am not upset that the CDN served me stale. I am upset that from now on I must check the ETag.",
  "Assumptions about bandwidth are more dangerous enemies of the user than slow networks.",
  "Why I Am So Fast.",
];

/**
 * A shuffled run through every tagline, reshuffled when it runs out.
 *
 * Random-with-a-bag rather than random-each-time: a fair coin repeats itself
 * often enough to look like a bug, and never getting through the list looks
 * like there are fewer taglines than there are.
 */
function makeBag(exclude?: string): string[] {
  const bag = [...TAGLINES];
  for (let i = bag.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  // A reshuffle can otherwise put the line that just showed at the front and
  // play it twice across the seam.
  if (exclude && bag[0] === exclude && bag.length > 1) [bag[0], bag[1]] = [bag[1], bag[0]];
  return bag;
}

/**
 * The line that shows first is the same on every load, deliberately: the
 * server prerenders this page, and a random pick during the first render
 * would not match what the browser draws when it hydrates.
 */
const FIRST = TAGLINES[0];

interface Slot {
  /** Monotonic, so React keys a replacement line as a new element and the
   *  enter animation runs again. */
  id: number;
  text: string;
}

export function ConfiguratorHero(): ReactElement {
  const [slots, setSlots] = useState<Slot[]>([{ id: 0, text: FIRST }]);
  const bag = useRef<string[]>([]);

  useEffect(() => {
    bag.current = makeBag(FIRST);
    const timer = setInterval(() => {
      setSlots((prev) => {
        const showing = prev[prev.length - 1];
        if (bag.current.length === 0) bag.current = makeBag(showing.text);
        const text = bag.current.pop() as string;
        // Two at a time: the one leaving and the one arriving. Anything older
        // has finished its animation and would only pile up in the DOM.
        return [showing, { id: showing.id + 1, text }];
      });
    }, DWELL_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    <header className="cfg-hero">
      {/* The page's own <h1> is hidden on this route (the front matter's title
          would repeat the navbar), so this is the document's heading. */}
      <h1 className="cfg-hero-title">MediaCache</h1>
      <img
        className="cfg-hero-logo"
        src={useBaseUrl("img/mediacache-logo.png")}
        // Decorative: the heading above already names the project, so a
        // screen reader announcing the logo too would just repeat it.
        alt=""
        width={256}
        height={256}
      />
      {/* Not a live region: a tagline reel announcing itself every four
          seconds would talk over whatever the reader is doing. */}
      <div className="cfg-hero-reel" aria-hidden="true">
        {slots.map((slot, i) => (
          <p
            key={slot.id}
            className={`cfg-hero-tagline ${i === slots.length - 1 ? "entering" : "leaving"}`}
          >
            {slot.text}
          </p>
        ))}
      </div>
      <p className="cfg-hero-hint">
        <span>Scroll to configure</span>
        <span className="cfg-hero-chevron" aria-hidden="true" />
      </p>
    </header>
  );
}
