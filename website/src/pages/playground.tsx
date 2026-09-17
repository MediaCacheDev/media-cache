import React from "react";
import Layout from "@theme/Layout";

import Playground from "@site/src/components/playground";

export default function PlaygroundPage() {
  return (
    <Layout
      title="Playground"
      description="A live media-cache instance and a simulated origin, both running in your browser - watch which requests happen and which don't."
    >
      <main className="container margin-vert--lg">
        <Playground />
      </main>
    </Layout>
  );
}
