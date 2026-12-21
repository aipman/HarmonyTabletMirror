'use strict';

const { z } = require('zod');

// Direct MCP calls and stored steps use the same normalized screen coordinates.
const coordinate = z.number().finite().min(0).max(1);
const point = { x: coordinate, y: coordinate };
const trajectory = z.array(z.strictObject(point)).min(2).max(64);
const pressDuration = z.number().int().min(350).max(6000).default(600);
const swipeDuration = z.number().int().min(30).max(10_000).default(300);
const systemKey = z.enum(['back', 'home', 'recent', 'volumeUp', 'volumeDown', 'power']);

module.exports = { point, trajectory, pressDuration, swipeDuration, systemKey };
