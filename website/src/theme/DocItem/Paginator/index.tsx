/**
 * Ends every doc page - guides and API reference alike - on the colophon,
 * below the previous / next cards. The Configurator is the exception: its
 * panes own the viewport, so it renders the colophon at the bottom of its own
 * scrolling column instead.
 */
import React from "react";
import Paginator from "@theme-original/DocItem/Paginator";
import { useDoc } from "@docusaurus/plugin-content-docs/client";
import Colophon from "@site/src/components/Colophon";

export default function PaginatorWithColophon(): React.ReactNode {
  const { metadata } = useDoc();
  return (
    <>
      <Paginator />
      {metadata.id !== "configurator" && <Colophon />}
    </>
  );
}
