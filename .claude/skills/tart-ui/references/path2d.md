# Path2D

From the Roblox docs: [guide](https://create.roblox.com/docs/ui/2D-paths), [Path2D](https://create.roblox.com/docs/reference/engine/classes/Path2D), [Path2DControlPoint](https://create.roblox.com/docs/reference/engine/datatypes/Path2DControlPoint).

A `Path2D` draws a stroked spline through control points, under a `ScreenGui`, `SurfaceGui` or any
GuiObject. Use it for strokes that react to runtime data: dividers, progress arcs, connectors, graph
lines, and paths to move other GuiObjects along. It has no fill, so a fixed filled shape is a
[tart-icons](../../tart-icons/SKILL.md) asset. `mount_story` and `screenshot_ui` don't draw it, so check
it with `capture_view` in a playtest.

## Making one

```lua
local path = Instance.new("Path2D")
path.Color3 = Color3.fromRGB(90, 140, 255)
path.Thickness = 3
path:SetControlPoints({
	Path2DControlPoint.new(UDim2.fromOffset(0, 0)),
	Path2DControlPoint.new(UDim2.fromOffset(100, 40),
		UDim2.fromOffset(-20, 0),   -- LeftTangent, relative to Position
		UDim2.fromOffset(20, 0)),  -- RightTangent, relative to Position
	Path2DControlPoint.new(UDim2.fromOffset(200, 0)),
})
path.Parent = frame
```

- Positions are relative to the path's parent. Tangents are offsets from their own point.
- A point with no tangents is a straight corner.
- `Closed = true` joins the last point to the first, from 3 points up.
- `Thickness` is in pixels, 0 to 100.
- A child `UIGradient` colours the stroke.
- `GetMaxControlPoints()` gives the limit. The docs say 100 there and 50 under `SetControlPoints`, so ask it before a long graph line.
- `SelectedControlPoint` and `SelectedControlPointData` are for Studio's editor. Game scripts can't read them.

Build it with `Instance.new` like other structure. When a point moves at runtime, call
`UpdateControlPoint(index, point)` or `SetControlPoints` from a `Vide.effect`. A rule can set `Closed`,
`Color3`, `Thickness`, `Visible` and `ZIndex` (`Path2D.Cyan { Color3 = "$Cyan" }`), with the same
[silent failures](../../tart-styling/SKILL.md#silent-failures) as any other class.

## Sampling and moving along the curve

`GetPositionOnCurveArcLength(t)` returns the `UDim2` at `t` from 0 to 1, evenly spaced along the length.
`GetTangentOnCurveArcLength(t)` returns the direction there, for turning something to face along the
path. `GetPositionOnCurve(t)` and `GetTangentOnCurve(t)` also take one `t` over the whole path, but bunch up near
bends. All four throw with fewer than two points.

Spread children evenly:

```lua
for index, child in children do
	child.Position = path:GetPositionOnCurveArcLength(index / (#children + 1))
end
```

Nothing follows a path by itself, so tween a `NumberValue` and sample it:

```lua
local sample = Instance.new("NumberValue")
sample.Changed:Connect(function(t)
	objectToAnimate.Position = path:GetPositionOnCurveArcLength(t)
end)
TweenService:Create(sample, TweenInfo.new(4, Enum.EasingStyle.Cubic, Enum.EasingDirection.InOut), { Value = 1 }):Play()
```

`GetLength()` (pixels, slow to call often) and `GetBoundingRect()` (a `Rect`, stroke included) measure the
whole curve. `ControlPointChanged` fires on every point edit, so listen to it instead of polling.
