import React from "react";
import { Composition } from "remotion";
import { DsCrawlerPromo } from "./DsCrawlerPromo";
import timeline from "./timeline.json";

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="DsCrawlerPromo"
      component={DsCrawlerPromo}
      durationInFrames={Math.ceil(timeline.total * timeline.fps)}
      fps={timeline.fps}
      width={1920}
      height={1080}
    />
  );
};
