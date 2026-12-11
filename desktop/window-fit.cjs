'use strict';

const minimumWindow = { width: 490, height: 410 };

function mirrorBounds(current, area, videoWidth, videoHeight) {
  const maxWidth = Math.round(area.width * 0.86);
  const maxHeight = Math.round(area.height * 0.88);
  const sidebarWidth = Math.min(248, Math.max(150, Math.round(maxWidth * 0.21)));
  const chromeWidth = 52 + sidebarWidth;
  const chromeHeight = 206;
  const scale = Math.min((maxWidth - chromeWidth) / videoWidth, (maxHeight - chromeHeight) / videoHeight, 1);
  const width = Math.min(area.width, Math.max(minimumWindow.width, Math.round(videoWidth * scale) + chromeWidth));
  const height = Math.min(area.height, Math.max(minimumWindow.height, Math.round(videoHeight * scale) + chromeHeight));
  const x = Math.min(area.x + area.width - width, Math.max(area.x, current.x + Math.round((current.width - width) / 2)));
  const y = Math.min(area.y + area.height - height, Math.max(area.y, current.y + Math.round((current.height - height) / 2)));
  return { x, y, width, height };
}

module.exports = { mirrorBounds, minimumWindow };
