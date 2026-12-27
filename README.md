# Whack-a-Pixel

A webcam arcade game that runs in the browser. Your finger is the hammer: hit the **red** pixels, avoid the **green** ones. If the camera can't be used, it falls back to mouse or touch.

- `index.html` - the page
- `game.js` - rules, scoring, levels, prizes and drawing
- `tracker.js` - webcam and hand tracking
- `art.js` - pixel letters and pictures
- `lib/` - Google's MediaPipe hand tracker (Apache 2.0 licence)

Hand tracking runs on the player's own device. The camera picture is never saved or sent.
