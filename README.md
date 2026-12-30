# Whack-a-Pixel

A webcam arcade game that runs in the browser. Point with one finger and put the white dot on the hammer onto a block for a tiny moment to hit it: smash the **red** pixels, avoid the **green** ones. Moving quickly past a block does not count. Reach 300 points in 60 seconds to win. If the camera can't be used, it falls back to mouse or touch.

- `index.html` - the page
- `game.js` - rules, scoring, the score bar, the 300-point goal and drawing
- `tracker.js` - webcam, fingertip tracking, and locking on to one hand
- `hand-worker.js` - runs the hand model in the background, so the game stays smooth
- `art.js` - pixel letters and pictures
- `lib/` - Google's MediaPipe hand tracker (Apache 2.0 licence)

Hand tracking runs on the player's own device. The camera picture is never saved or sent.
