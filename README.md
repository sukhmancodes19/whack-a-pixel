# Whack-a-Pixel

A webcam arcade game that runs in the browser. Point with one finger and move it onto a block to hit it: smash the **red** pixels, avoid the **green** ones. Even passing over a green counts. If the camera can't be used, it falls back to mouse or touch.

- `index.html` - the page
- `game.js` - rules, scoring, levels, the 300-point goal and drawing
- `tracker.js` - webcam, fingertip tracking, and locking on to one hand
- `hand-worker.js` - runs the hand model in the background, so the game stays smooth
- `art.js` - pixel letters and pictures
- `lib/` - Google's MediaPipe hand tracker (Apache 2.0 licence)

Hand tracking runs on the player's own device. The camera picture is never saved or sent.
