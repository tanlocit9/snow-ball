import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const baselinePath = process.env.SNOW_BALL_BASELINE;

function loadGame(path) {
  const html = fs.readFileSync(path, "utf8");
  for (const [, text] of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))
    new vm.Script(text);
  const between = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
  const simulation = [
    between("      function makeSnowball(", "      function drawRoofSnow("),
    between("      function snowWork(", "      function drawEffects("),
    between("      function collide(", "      function addShatterEffect("),
    between("      function track(", '      addEventListener("pointermove"'),
    between("        const me = Math.random()", "      }\n    </script>"),
  ].join("\n");
  return new Function("channelStub", "clock", "setInterval", "id", `
    const performance = { now: () => clock.now };
    const Date = { now: () => clock.now };
    const Math = Object.create(globalThis.Math);
    Math.random = () => ({ toString: () => "0." + id });
    const supabase = { createClient: () => ({ channel: () => channelStub }) };
    const SUPABASE_URL = "", SUPABASE_KEY = "", room = "REGRESSION";
    let balls = [], nextBallId = 2, cap = [0], pile = [0], roomGame, effectAt;
    const box = { top: 300, left: 50, right: 850 }, view = { x: 0, y: 0, scale: 1 };
    const GRAVITY = 1400, PUSH_PADDING = 14, CEIL = 15, w = 960, h = 640;
    const newPlayer = () => ({ x: -999, y: -999, dx: 0, trail: [] });
    const mouse = newPlayer(), statusEl = {}, profile = { name: "", color: "#ffffff" };
    const addEventListener = () => {}, gloveOf = () => "";
    const document = {
      createElement: () => ({ style: {}, firstChild: {}, lastChild: {}, remove() {} }),
      body: { append() {} },
    };
    const addShatterEffect = () => { effectAt ??= clock.now; };
    ${simulation}
    return {
      seed(ball) { balls.push(ball); },
      input(x, y, action) {
        track(mouse, x, y, clock.now);
        if (action) localAction(action);
      },
      step(dt) {
        const players = roomGame.simulationPlayers();
        if (players) snowWork(dt, players);
        const ball = balls.find(ball => ball.id === 1 && !ball.broken);
        const display = ball && roomGame.displayBall(ball);
        return {
          t: clock.now, x: display?.x, y: display?.y, effectAt,
          balls: balls.filter(b => !b.broken).map(b => ({
            id: b.id, vx: b.vx, holder: b.holder?.id ?? b.holderId ?? null,
          })),
        };
      },
    };
  `);
}

const game = loadGame(new URL("../index.html", import.meta.url));
const baseline = baselinePath && loadGame(baselinePath);
const relayDelay = 40;
const frameMs = 1000 / 60;

const oneBall = [{ id: 1, x: 370 }];

function runRoom(makeGame, duration, actions = [], seed = []) {
  const clock = { now: 0 }, queue = [], messages = [], frames = { H: [], C: [] };
  let presence = { H: [{ joinedAt: 1 }], C: [{ joinedAt: 2 }] };
  function makePlayer(id, other) {
    let status, tick;
    const handlers = new Map();
    const channel = {
      on(_, { event }, fn) { handlers.set(event, fn); return this; },
      subscribe(fn) { status = fn; return this; },
      track: async () => "ok",
      presenceState: () => presence,
      send(message) {
        messages.push({ at: clock.now, ...message });
        queue.push({ to: other, due: clock.now + relayDelay, ...message });
      },
    };
    const player = makeGame(channel, clock, (fn, ms) => { assert.equal(ms, 100); tick = fn; }, id);
    status("SUBSCRIBED");
    handlers.get("sync")();
    return { ...player, tick, handlers };
  }
  const players = { H: makePlayer("H", "C"), C: makePlayer("C", "H") };
  for (const ball of seed) players.H.seed({
    y: 285, r: 15, angle: 0, vx: 0, vy: 0, fallen: false, inside: new WeakSet(), ...ball,
  });
  const scheduled = new Map();
  for (const item of actions) scheduled.set(item.t, [...(scheduled.get(item.t) ?? []), item]);
  let nextFrame = 0, delivered = 0;
  for (let t = 0; t < duration; t++) {
    clock.now = t;
    while (queue[delivered]?.due <= t) {
      const message = queue[delivered++];
      players[message.to].handlers.get(message.event)({ payload: message.payload });
    }
    for (const action of scheduled.get(t) ?? []) {
      if (action.presence) {
        presence = action.presence;
        for (const player of Object.values(players)) player.handlers.get("sync")();
      } else {
        players[action.id].input(action.x, action.y, action.action);
      }
    }
    if (t % 100 === 0) for (const player of Object.values(players)) player.tick();
    if (t >= nextFrame) {
      for (const id of ["H", "C"]) frames[id].push(players[id].step(frameMs / 1000));
      nextFrame += frameMs;
    }
  }
  return { messages, frames };
}

function usage(messages, start, duration) {
  const counts = { map: 0, glove: 0, shatter: 0 };
  const eventsBySecond = Array(duration / 1000).fill(0);
  for (const { at, event } of messages) {
    if (at >= start && at < start + duration) counts[event]++;
    for (const eventTime of [at, at + relayDelay]) {
      if (eventTime >= start && eventTime < start + duration)
        eventsBySecond[Math.floor((eventTime - start) / 1000)]++;
    }
  }
  const quota = eventsBySecond.reduce((sum, n) => sum + n, 0);
  return { ...counts, quota, peakSentAndDeliveredPerSecond: Math.max(...eventsBySecond) };
}

test("an idle two-player room keeps one map per second without waking on heartbeats", () => {
  const measure = (build) => usage(runRoom(build, 33000).messages, 3000, 30000);
  const after = measure(game);
  assert.deepEqual(after, { map: 30, glove: 20, shatter: 0, quota: 100, peakSentAndDeliveredPerSecond: 6 });
  if (baseline) console.log("IDLE", { before: measure(baseline), after });
});

test("an idle host sends a keyframe on the next tick when a peer joins", () => {
  const presence = { H: [{ joinedAt: 1 }], C: [{ joinedAt: 3 }] };
  const { messages } = runRoom(game, 4500, [
    { t: 2200, presence: { H: presence.H } },
    { t: 2530, presence },
  ]);
  assert.equal(messages.find(({ at, event }) => at >= 2530 && event === "map")?.at, 2600);
});

function gesture(id, shouldShatter) {
  return Array.from({ length: 61 }, (_, index) => ({
    id, t: 2330 + index * 10, x: 370 + index * 2,
    y: 285 + (shouldShatter ? 18 - 285 : 205 - 285) * (index / 60),
    action: index === 0 ? "down" : index === 60 ? "up" : "",
  }));
}

function measureGesture(build, id, shouldShatter) {
  const steps = gesture(id, shouldShatter);
  const down = steps[0].t, up = steps.at(-1).t;
  const { messages, frames } = runRoom(build, up + 500, steps, oneBall);
  const ack = messages.find(({ at, event, payload }) =>
    at >= down && event === "map" && payload.balls[0]?.holderId === id);
  assert.ok(ack);
  const latency = {};
  for (const [side, samples] of Object.entries(frames)) {
    const moving = samples.find(row => row.t >= down && row.x > 370.25);
    assert.ok(moving);
    latency[side] = { downToMovement: moving.t - down };
    if (shouldShatter) {
      const effect = samples.find(row => row.effectAt !== undefined);
      assert.ok(effect);
      assert.equal(effect.x, undefined);
      latency[side].upToShatter = effect.t - up;
    } else {
      const dropped = samples.filter(row => row.t >= up && row.y !== undefined);
      const highest = dropped.reduce((a, b) => a.y < b.y ? a : b);
      const falling = dropped.find(row => row.t > highest.t && row.y > highest.y + 0.25);
      assert.ok(falling);
      latency[side].upToFalling = falling.t - up;
    }
  }
  return { grabMapDelay: ack.at - down, ...latency };
}

for (const id of ["H", "C"]) for (const shatter of [false, true]) {
  test(`${id} starts ${shatter ? "a shatter" : "a release"} from idle with active map timing`, () => {
    const after = measureGesture(game, id, shatter);
    assert.ok(after.grabMapDelay <= 100 + (id === "C" ? relayDelay : 0));
    assert.ok(after[id].downToMovement <= 2 * frameMs);
    assert.ok(after[id === "H" ? "C" : "H"].downToMovement <= 2 * 100);
    if (shatter) assert.ok(after.C.upToShatter <= 2 * relayDelay + 2 * frameMs);
    else assert.ok(after[id].upToFalling <= 2 * frameMs);
    if (baseline) {
      const before = measureGesture(baseline, id, shatter);
      assert.deepEqual(after, before);
      console.log("GESTURE", { id, shatter, before, after });
    }
  });
}

test("a fast client flick between input ticks continues upward after the host confirms", () => {
  const up = 2860;
  const actions = [
    { id: "C", t: 2330, x: 370, y: 285, action: "down" },
    { id: "C", t: 2815, x: 370, y: 281 },
    { id: "C", t: 2835, x: 370, y: 263 },
    { id: "C", t: up, x: 370, y: 235, action: "up" },
  ];
  function measure(build) {
    const { messages, frames } = runRoom(build, 3800, actions, oneBall);
    const ack = messages.find(({ at, event, payload }) =>
      at >= up && event === "map" && payload.actions.C === 2);
    assert.ok(ack);
    const rendered = frames.C.filter(({ t, y }) => t > up && t <= ack.at + relayDelay + 125 && y !== undefined);
    const reversals = rendered.slice(1).map((frame, index) =>
      frame.y - rendered[index].y).filter(delta => delta > 0.25);
    const launch = messages.find(({ at, event, payload }) =>
      at === up && event === "glove" && payload.id === "C" && payload.action === "up");
    const lateFrames = frames.C.filter(({ t, y }) => t >= up + 520 && y !== undefined);
    return {
      ackVy: ack.payload.balls[0].vy,
      releaseFrom: launch?.payload.releaseFrom,
      releasePackets: messages.filter(({ at, event, payload }) => at >= up && event === "glove" && payload.id === "C").length,
      fallsAgain: lateFrames.at(-1).y > lateFrames[0].y,
      worstBackwardPx: Math.round(Math.max(0, ...reversals) * 10) / 10,
    };
  }
  const after = measure(game);
  if (baseline) {
    const before = measure(baseline);
    assert.equal(after.releasePackets, before.releasePackets);
    console.log("FAST_FLICK", { before, after });
  }
  assert.deepEqual(after.releaseFrom, { x: 370, y: 281, t: 2815 });
  assert.ok(after.ackVy < -300, "host should confirm an upward throw");
  assert.equal(after.worstBackwardPx, 0);
  assert.equal(after.fallsAgain, true);
});

test("a stationary held ball stays at 10 Hz so client prediction keeps its acknowledgment", () => {
  const { messages } = runRoom(game, 6000, [{ id: "C", t: 2330, x: 370, y: 285, action: "down" }], oneBall);
  const heldMaps = messages.filter(({ at, event, payload }) =>
    at >= 2800 && event === "map" && payload.balls[0]?.holderId === "C");
  assert.equal(heldMaps.length, 32);
  assert.ok(heldMaps.every(({ at }, index) => index === 0 || at - heldMaps[index - 1].at === 100));
});

test("release coalesces the next pointer update without delaying another grab", () => {
  const { messages } = runRoom(game, 500, [
    { id: "C", t: 20, x: 300, y: 100, action: "down" },
    { id: "C", t: 60, x: 320, y: 100, action: "up" },
    { id: "C", t: 90, x: 325, y: 100 },
    { id: "C", t: 110, x: 330, y: 100, action: "down" },
    { id: "C", t: 140, x: 360, y: 100 },
  ]);
  const peer = messages.filter(({ event, payload }) => event === "glove" && payload.id === "C");
  assert.deepEqual(peer.map(({ at, payload }) => [at, payload.action, payload.x]), [
    [0, "", -999], [20, "down", 300], [60, "up", 320], [110, "down", 330], [200, "", 360],
  ]);
});

test("a two-player 30-second click-and-move burst stays below 100 Broadcast messages per second", () => {
  const actions = [];
  for (let t = 2700; t < 33000; t += 10) {
    for (const id of ["H", "C"]) {
      const phase = (t + (id === "H" ? 0 : 10)) % 200;
      actions.push({
        id, t, x: 300 + (t % 900) / 5, y: 100,
        action: phase === 20 ? "down" : phase === 60 ? "up" : "",
      });
    }
  }
  const measure = (build) => usage(runRoom(build, 33000, actions).messages, 3000, 30000);
  const after = measure(game);
  assert.deepEqual(after, { map: 300, glove: 900, shatter: 0, quota: 2400, peakSentAndDeliveredPerSecond: 80 });
  if (baseline) {
    const before = measure(baseline);
    assert.equal(before.map, after.map);
    assert.equal(before.quota, 3000);
    assert.equal(before.peakSentAndDeliveredPerSecond, 100);
    console.log("SPAM", { before, after });
  }
});

test("a fresh grab can still win a close race during post-release coalescing", () => {
  const pointer = (id, t, x, y, action) => ({ id, t, x, y, action });
  const approaches = [
    pointer("C", 2180, 300, 285, "down"), pointer("C", 2290, 300, 285, "up"),
    pointer("C", 2310, 325, 210), pointer("C", 2330, 350, 220),
    pointer("H", 2280, 460, 210), pointer("H", 2310, 420, 212), pointer("H", 2330, 390, 225),
  ];
  for (const [hostDown, winner] of [[2340, "H"], [2370, "H"], [2400, "C"]]) {
    const actions = [...approaches, pointer("H", hostDown, 370, 285, "down"), pointer("C", 2340, 370, 285, "down")];
    const measure = (build) => {
      const { frames, messages } = runRoom(build, 3000, actions, [{ id: 1, x: 370 }, { id: 2, x: 300 }]);
      const grab = messages.find(({ at, event, payload }) =>
        at >= 2330 && event === "glove" && payload.id === "C" && payload.action === "down");
      assert.equal(grab?.at, 2340);
      assert.equal(grab?.payload.ballId, 1);
      const outcome = {};
      for (const id of ["H", "C"]) {
        const owner = (frame) => frame.balls.find(ball => ball.id === 1)?.holder;
        const first = frames[id].find(frame => owner(frame));
        assert.ok(first);
        assert.equal(owner(first), winner);
        assert.equal(owner(frames[id].at(-1)), winner);
        outcome[id] = first.t;
      }
      return outcome;
    };
    const after = measure(game);
    if (baseline) assert.deepEqual(after, measure(baseline));
  }
});

test("a client swiping immediately after release still pushes the next ball", () => {
  const measure = (build, releaseTime) => {
    const input = (t, x, action) => ({ id: "C", t, x, y: 285, action });
    const actions = [
      input(2100, 340, "down"), input(2200, 350), input(2300, 360), input(releaseTime, 370, "up"),
      input(releaseTime + 20, 388), input(releaseTime + 40, 420),
      input(releaseTime + 60, 450), input(releaseTime + 85, 480),
    ];
    const { frames, messages } = runRoom(build, 2900, actions, [{ id: 1, x: 340 }, { id: 2, x: 430 }]);
    assert.ok(frames.H.some(frame => frame.t < releaseTime && frame.balls.find(ball => ball.id === 1)?.holder === "C"));
    assert.equal(messages.find(({ event, payload }) =>
      event === "glove" && payload.id === "C" && payload.action === "up")?.at, releaseTime);
    const pushed = frames.H.find(frame => frame.t >= releaseTime && frame.balls.some(ball => ball.id === 2 && ball.vx > 0));
    return pushed ? { at: pushed.t, vx: pushed.balls.find(ball => ball.id === 2).vx } : null;
  };
  for (let phase = -50; phase < 50; phase += 5) {
    const t = 2460 + phase;
    const after = measure(game, t);
    if (phase >= -15 && phase <= 0) assert.ok(after, `Missed a swipe after release at ${t}`);
    if (baseline) assert.deepEqual(after, measure(baseline, t), `Different push after release at ${t}`);
  }
});
