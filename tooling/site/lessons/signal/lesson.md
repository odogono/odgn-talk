# Send a signal

“Look for three short flashes,” the keeper tells the crew by radio. Can you send that signal to guide the boat home?

## Action

How many flashes will one click give you? Make a prediction, then click the tower once and count.

## Explanation

Each trip from `repeat` to `end repeat` makes one flash. The first `wait 500 ms` keeps the beam on for half a second. The second keeps it dark long enough to see the gap.

## Challenge

Change the repeat count so one click gives three flashes. Keep the half-second rhythm and finish in darkness. Press Run to watch your signal.

## Hint

Look at `repeat 2 times`. Each trip through the loop gives the boat one flash. Leave both waits inside the loop.

## Solution

Use `repeat 3 times`. Keeping the second wait inside the loop gives the crew time to see darkness between flashes.

## For programmers

All three flashes belong to one Run. A wait suspends that Run and preserves its place in the loop.
