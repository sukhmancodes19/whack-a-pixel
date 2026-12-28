# Whack-a-Pixel

A webcam arcade game that runs in the browser. Move your fist to aim and bump it towards the camera to hit: smash the **red** pixels, avoid the **green** ones. If the camera can't be used, it falls back to mouse or touch.

- `index.html` - the page
- `game.js` - rules, scoring, levels, prizes and drawing
- `tracker.js` - webcam, aiming, bump detection, and locking on to one hand
- `hand-worker.js` - runs the hand model in the background, so the game stays smooth
- `art.js` - pixel letters and pictures
- `lib/` - Google's MediaPipe hand tracker (Apache 2.0 licence)

Hand tracking runs on the player's own device. The camera picture is never saved or sent.
