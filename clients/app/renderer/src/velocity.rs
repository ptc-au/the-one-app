// How fast a finger was going as it let go: Flutter's `VelocityTracker` and `IOSScrollViewFlingVelocityTracker`
// (flutter/packages/flutter/lib/src/gestures/velocity_tracker.dart, lsq_solver.dart), as Waft ports them
// (github.com/waos-dev/waft, crates/waft-gestures/src/velocity_tracker.rs, lsq_solver.rs) at commit
// 0a2fd5c7, cut down to the renderer's points and milliseconds.
// Copyright (c) 2026 The Waft Authors. Licensed under the MIT License:
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
// permit persons to whom the Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or substantial portions of
// the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
// THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
// TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// The Flutter parts it ports are Copyright 2013 The Flutter Authors, BSD-3-Clause (LICENSE in
// clients/app/renderer/flutter). This file is changed from the originals.

//! Where a finger has been lately, for how fast it was going as it lets go, by whatever clock its caller keeps, in
//! milliseconds: a screen's, which an agent's paused clock steps, or the system's (`motion::now`).

use crate::geometry::{Point, point};

/// How many of its last positions are kept.
const HISTORY: usize = 20;
/// How far back a finger's speed is fitted, in milliseconds.
const HORIZON: f64 = 100.0;
/// A finger that hasn't moved for this long, in milliseconds, is taken to have stopped, and a gap this long between
/// two positions ends what's fitted.
const STOPPED: f64 = 40.0;
/// How few positions a fit needs.
const FEWEST: usize = 3;

#[derive(Default)]
pub struct Velocity {
    /// Its last positions with their times, oldest first.
    lately: Vec<(f64, Point<f32>)>,
}

impl Velocity {
    /// The finger is at `at` at `time`.
    pub fn add(&mut self, at: Point<f32>, time: f64) {
        if self.lately.len() == HISTORY {
            self.lately.remove(0);
        }
        self.lately.push((time, at));
    }

    /// Where it was last.
    pub fn last(&self) -> Option<Point<f32>> {
        self.lately.last().map(|(_, at)| *at)
    }

    /// Whether its last position is old enough, at `time`, that it stopped there.
    fn stopped(&self, time: f64) -> bool {
        self.lately.last().is_none_or(|(last, _)| time - last > STOPPED)
    }

    /// How fast it's been going until `time`, in points a second, along and down: Flutter's `VelocityTracker`'s,
    /// a parabola fitted to its last tenth of a second of positions, its slope at the last. A finger that stopped
    /// before it let go, or has fewer than three positions to fit, was going at none.
    pub fn get(&self, time: f64) -> Point<f32> {
        if self.stopped(time) {
            return point(0.0, 0.0);
        }
        let newest = self.lately[self.lately.len() - 1].0;
        let (mut when, mut xs, mut ys) = (Vec::new(), Vec::new(), Vec::new());
        let mut before = newest;
        for (at, along) in self.lately.iter().rev() {
            if newest - at > HORIZON || (at - before).abs() > STOPPED {
                break;
            }
            before = *at;
            when.push(at - newest);
            xs.push(f64::from(along.x));
            ys.push(f64::from(along.y));
        }
        if when.len() < FEWEST {
            return point(0.0, 0.0);
        }
        match (slope(&when, &xs), slope(&when, &ys)) {
            (Some(x), Some(y)) => point((x * 1000.0) as f32, (y * 1000.0) as f32),
            _ => point(0.0, 0.0),
        }
    }

    /// How fast it's been going until `time`, as a scroll view is flung by it on an iPhone: Flutter's
    /// `IOSScrollViewFlingVelocityTracker`'s, the speeds between its last positions weighted 0.6, 0.35 and 0.05 from
    /// the third back. A finger that stopped before it let go was going at none.
    pub fn fling(&self, time: f64) -> Point<f32> {
        if self.stopped(time) {
            return point(0.0, 0.0);
        }
        let between = |back: usize| {
            let n = self.lately.len();
            let Some(start) = (n >= back + 2).then(|| self.lately[n - back - 2]) else { return point(0.0, 0.0) };
            let end = self.lately[n - back - 1];
            let seconds = ((end.0 - start.0) / 1000.0) as f32;
            if seconds <= 0.0 { point(0.0, 0.0) } else { point((end.1.x - start.1.x) / seconds, (end.1.y - start.1.y) / seconds) }
        };
        let (third, second, newest) = (between(2), between(1), between(0));
        point(third.x * 0.6 + second.x * 0.35 + newest.x * 0.05, third.y * 0.6 + second.y * 0.35 + newest.y * 0.05)
    }
}

/// The slope at 0 of the parabola that best fits `along` at the times `when`, by least squares, as Flutter's
/// `LeastSquaresSolver` solves it (modified Gram-Schmidt on the powers of `when`): none when the times don't tell its
/// terms apart.
fn slope(when: &[f64], along: &[f64]) -> Option<f64> {
    const DEGREE: usize = 2;
    const TINY: f64 = 1e-10;
    let dot = |a: &[f64], b: &[f64]| a.iter().zip(b).map(|(a, b)| a * b).sum::<f64>();
    // The powers of the times: `a[i]` is `when^i`.
    let a: Vec<Vec<f64>> = (0..=DEGREE).map(|i| when.iter().map(|t| t.powi(i as i32)).collect()).collect();
    let mut q: Vec<Vec<f64>> = Vec::new();
    let mut r = [[0.0; DEGREE + 1]; DEGREE + 1];
    for j in 0..=DEGREE {
        let mut column = a[j].clone();
        for (i, earlier) in q.iter().enumerate() {
            let shared = dot(&column, earlier);
            column.iter_mut().zip(earlier).for_each(|(c, e)| *c -= shared * e);
            r[i][j] = dot(earlier, &a[j]);
        }
        let norm = dot(&column, &column).sqrt();
        if norm < TINY {
            return None;
        }
        column.iter_mut().for_each(|c| *c /= norm);
        r[j][j] = dot(&column, &a[j]);
        q.push(column);
    }
    let mut coefficient = [0.0; DEGREE + 1];
    for i in (0..=DEGREE).rev() {
        coefficient[i] = dot(&q[i], along);
        for j in i + 1..=DEGREE {
            coefficient[i] -= r[i][j] * coefficient[j];
        }
        coefficient[i] /= r[i][i];
    }
    Some(coefficient[1])
}
