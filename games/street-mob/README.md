# Street Mob — RBLVNT Games Lab

Static WebGL 2 game. No assets, dependencies, accounts, tracking, ads or payments are loaded during play. The site entry is /games/ and the game is /games/street-mob/. Run any static HTTP server from repository root (for example python -m http.server 8000) and navigate to /games/street-mob/. The game file also works locally in a compatible browser.

Controls: drag to aim on touch or mouse; use arrows or A/D on keyboard. Continuous firing. Pause with Escape or pause button. Sound is off by default and can be enabled in the HUD.

Four districts, moving multiplier gates, side-street enemy entries, blockers, giants, base health, win/loss and replay. All art is procedural geometry; the crowd uses WebGL instancing with distant LOD and capped counts. The simulation uses a fixed timestep and seeded random number generator. LEVELS defines content; Battle is independent of DOM and graphics, so future progression and packaging can build around the simulation.

Tests: node games/street-mob/test.cjs. Optional real Chromium smoke: npm install --no-save playwright; npx playwright install chromium; node games/street-mob/browser-test.cjs. Real-device Safari/iPhone frame-rate and visual review are still required before release. The browser test writes local screenshots under street-mob-test-artifacts/; do not commit them.

Reference direction: the urban defense mode discussed at https://www.reddit.com/r/mobcontrolgame/comments/1t55mb7/mob_control_street_control/ and ad examples at https://www.youtube.com/@MobControlAds/shorts. This is original implementation and art, not copied game assets. No production deployment is authorized by this branch.
