// NotFound — the body for an address no route owns (`*`). Its own page, because the route used to
// render the build-time placeholder: anyone who mistyped a URL was told "The Console · in progress /
// This page is being ported." — that the product is unfinished (a-console-that-says-less, false
// statement 14). It says what is true, and offers the one way back.
//
// It lives in `_placeholder/` because that directory is what owned the `*` body; the placeholder
// itself is gone (every page group has long since landed).

import { Link } from "react-router-dom";
import styles from "./NotFound.module.css";

export function NotFound(): JSX.Element {
  return (
    <div className={styles.body}>
      <div className={styles.kicker}>Not found</div>
      <h1 className={styles.headline}>No page at this address.</h1>
      <Link to="/" className={styles.link}>
        Back to the Gatehouse <span aria-hidden="true">→</span>
      </Link>
    </div>
  );
}
