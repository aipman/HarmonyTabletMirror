'use strict';

const minimumWindow = { width: 490, height: 410 };

function mirrorBounds(current, area, videoWidth, videoHeight) {
  const maxWidth = Math.round(area.width * 0.86);
  const maxHeight = Math.round(area.height * 0.88);
  const chromeWidth = 52;
  const sidebarWidth = width => Math.min(490, Math.max(196, Math.round(width * 0.36)));
  const chromeHeight = 206;
  const scale = Math.min((maxWidth - chromeWidth - sidebarWidth(maxWidth)) / videoWidth, (maxHeight - chromeHeight) / videoHeight, 1);
  const contentWidth = Math.round(videoWidth * scale) + chromeWidth;
  const width = Math.min(area.width, Math.max(minimumWindow.width, contentWidth + sidebarWidth(contentWidth / 0.64)));
  const height = Math.min(area.height, Math.max(minimumWindow.height, Math.round(videoHeight * scale) + chromeHeight));
  const x = Math.min(area.x + area.width - width, Math.max(area.x, current.x + Math.round((current.width - width) / 2)));
  const y = Math.min(area.y + area.height - height, Math.max(area.y, current.y + Math.round((current.height - height) / 2)));
  return { x, y, width, height };
}

module.exports = { mirrorBounds, minimumWindow };
