// The paper in the preview comes out of the slot while the printer prints. It moves at the speed the paper
// should, but never gets ahead of what the printer has taken, so it stops when the printer does.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});

  // How much of the paper is out (0 to 1) after dt seconds. speed is the most it moves in a second, and it
  // slows down as it reaches limit. Less than a pixel away counts as there.
  function advance(at, { limit, speed, height }, dt) {
    const left = limit - at;
    if (left * height < 1) return Math.max(at, limit);
    return at + Math.min(left, dt * Math.min(speed, left * 6));
  }

  // preview gets data-printing while there's something to see. paper is what moves, inside stage.
  function createFeed({ preview, stage, paper }) {
    const calm = matchMedia("(prefers-reduced-motion: reduce)");
    let at = 1, limit = 1, speed = 1;
    let frame = 0, last = 0;
    let over = null; // called once the last paper is all the way out

    const place = () => { paper.style.translate = at < 1 ? `0 ${(at - 1) * 100}%` : ""; };

    function tick(now) {
      // A tab that was hidden carries on from where it was.
      at = advance(at, { limit, speed, height: paper.offsetHeight }, Math.min(0.1, (now - last) / 1000));
      last = now;
      place();
      frame = requestAnimationFrame(tick);
      if (at === 1 && over) settle();
    }

    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      at = limit = 1;
      place();
      delete preview.dataset.printing;
      stage.style.paddingInlineEnd = "";
      over?.();
      over = null;
    }

    // Torn off: a small swing, and it's done.
    function settle() {
      const done = over;
      over = null;
      cancelAnimationFrame(frame);
      endWith(paper.animate(
        { translate: ["0 0", "0 0.375rem", "0 0", "0 0"], rotate: ["0deg", "1.2deg", "-0.6deg", "0deg"] },
        { duration: 600, easing: "ease-in-out" },
      )).finally(done);
    }

    // Everything stops after this animation, unless it's cancelled because another print starts.
    const endWith = (animation) => animation.finished.then(() => { if (frame) stop(); }, () => {});

    // Leaves a copy of the paper as it is now, which moves away by itself.
    function leave(keyframes, options) {
      if (document.hidden || at === 0) return;
      const ghost = paper.cloneNode(true);
      for (const part of [ghost, ...ghost.querySelectorAll("[id]")]) part.removeAttribute("id");
      ghost.querySelector(".mark").remove();
      ghost.querySelector("canvas").getContext("2d").drawImage(paper.querySelector("canvas"), 0, 0);
      ghost.ariaHidden = "true";
      ghost.style.clipPath = `inset(${(1 - at) * 100}% -1rem -1rem)`; // only what had come out
      stage.append(ghost);
      ghost.animate(keyframes, { fill: "forwards", ...options }).finished.finally(() => ghost.remove());
    }
    const fall = () => leave(
      { translate: [paper.style.translate || "0 0", `0 ${stage.clientHeight + 40}px`], rotate: ["0deg", "7deg"], opacity: [1, 1, 0] },
      { duration: 550, easing: "ease-in" },
    );

    return {
      get moves() { return !calm.matches; },

      // Starts the next paper. paint() puts it in the preview, and seconds is how long it should take.
      next(paint, seconds) {
        if (calm.matches) { paint(); return; }
        for (const animation of paper.getAnimations()) animation.cancel();
        if (preview.dataset.printing !== undefined) fall();
        else leave({ translate: ["0 0", "0 -100%"] }, { duration: 250, easing: "ease-in" }); // back in, to start
        // The scrollbar goes while it prints, but the paper mustn't get wider.
        if (preview.dataset.printing === undefined) stage.style.paddingInlineEnd = `${stage.offsetWidth - stage.clientWidth}px`;
        preview.dataset.printing = "";
        stage.scrollTop = 0;
        paint();
        at = limit = 0;
        speed = 1.1 / Math.max(0.8, seconds);
        over?.();
        over = null;
        place();
        cancelAnimationFrame(frame);
        last = performance.now();
        frame = requestAnimationFrame(tick);
      },

      // done: how much of this paper the printer has taken, 0 to 1.
      progress(done) { if (frame) limit = Math.max(limit, Math.min(1, done)); },

      // Resolves when the paper is out. If the printer says it's finished, what's left comes out quickly.
      finish(confirmed) {
        if (!frame) return Promise.resolve();
        limit = 1;
        if (confirmed) speed = Math.max(speed, (1 - at) / 0.4);
        return new Promise((resolve) => { over = resolve; });
      },

      // Printing ended early: what came out falls, and the whole design is back.
      drop() {
        if (!frame) return;
        cancelAnimationFrame(frame);
        fall();
        at = limit = 1;
        place();
        endWith(paper.animate({ opacity: [0, 1] }, { duration: 400, delay: 200, fill: "backwards" }));
      },

      // The design changed, so show all of it now.
      rest() { if (frame) stop(); },
    };
  }

  TP.feed = { advance, createFeed };
})();
