# A ship approaches

The boat is coming home through the dusk. The crew can ask the keeper for a signal, but will they see it in time?

## Action

Press Ask for a signal. Watch the beam and the keeper’s reply, then select the lighthouse to see its Script.

## Explanation

The boat sends `signal` to the lighthouse. The Handler `on signal` turns on the light, waits, then turns it off. It sends `received` back to the boat, where `on received` changes the label.

## Challenge

Give the crew two seconds of light. Keep the boat waiting until the beam goes dark, then let it show “Signal received”.

## Hint

Select Lighthouse and look between `show beam` and `hide beam`. Which line controls how long the crew can see the light?

## Solution

In the lighthouse Script, change `wait 1 s` to `wait 2 s`. Keep the boat Script as it was. Try changing a message name on just one side, then match the names again.

## For programmers

The two Scripts run in one Group. A send puts a message in the receiver’s mailbox. The acknowledgement here is another message, sent explicitly by the lighthouse.
