'use strict';

function placePreviewBox(target, region) {
  const { x, y, width, height } = region;
  Object.assign(target.style, {
    left: x * 100 + '%', top: y * 100 + '%', width: width * 100 + '%', height: height * 100 + '%',
  });
}

function revealPreviewRegion(stage, screen, overlay, region) {
  if (overlay.hidden || stage.dataset.display !== 'original') return;
  // Scroll only the preview, never the window or the step editor.
  const left = screen.offsetLeft + region.x * screen.offsetWidth;
  const top = screen.offsetTop + region.y * screen.offsetHeight;
  const width = region.width * screen.offsetWidth;
  const height = region.height * screen.offsetHeight;
  if (left < stage.scrollLeft || left + width > stage.scrollLeft + stage.clientWidth) {
    stage.scrollLeft = left + (width - stage.clientWidth) / 2;
  }
  if (top < stage.scrollTop + 26 || top + height > stage.scrollTop + stage.clientHeight) {
    stage.scrollTop = top + (height - stage.clientHeight) / 2;
  }
}

function alignPreviewOverlay(overlay, screen) {
  // Both elements share the same scrolling origin in 1:1 mode, including letterboxing in fit mode.
  Object.assign(overlay.style, {
    left: screen.offsetLeft + 'px', top: screen.offsetTop + 'px',
    width: screen.offsetWidth + 'px', height: screen.offsetHeight + 'px',
  });
}
