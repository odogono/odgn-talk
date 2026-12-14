# Two clicks, one light

The keeper clicks once, then again one second later. Will the second click give the boat another second of light?

## Action

When will the light first go out? Count from the first click. Try two clicks and follow the Runs in the log.

## Explanation

Each click starts a Run. Both share one beam. With the original two-second wait, Run 1 hides the beam at 2 s while Run 2 is still waiting. At 3 s Run 2 hides it again, but the light is already off.

## Try it yourself

Change `wait 2 s` to `wait 3 s` and try two clicks again. Pause while both Runs are waiting. Step forward to see which Run reaches `hide beam` first. Reset restores the original Script.

## For programmers

Each click delivers a separate message. The default policy lets another Run start while the first waits. Each Run keeps its own deadline. Both control the same beam.
