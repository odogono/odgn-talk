// Package driverhook connects the Pool to deadline changes between Pumps.
package driverhook

import "time"

// Bind is installed by northtalk and called before the Pool publishes a Group.
var Bind func(group any, update func(time.Time))
