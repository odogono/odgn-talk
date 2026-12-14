# Make it flash

Sailors recognise a lighthouse by its rhythm. A steady light could be a window on shore. Give this one a short, unmistakable flash.

## Action

Click the tower. Watch where the code pauses.

## Explanation

The Handler shows the beam, waits for two seconds, then hides it. Each time the Handler starts, NorthTalk makes a Run. A waiting Run remembers where to continue.

## Challenge

Make the light shine for exactly three seconds after one click, then go dark. Check your answer whenever you like.

## Hint

Look at the number before `s`. It controls how long the Run waits before hiding the beam.

## Solution

Replace `wait 2 s` with `wait 3 s`. You can also try two waits that add up to three seconds.

## For programmers

The clock belongs to the application running the Script. A wait lets other Runs start while this one is suspended.
