# Roblox UI styling, distilled from the official docs

Sources: [ui/styling](https://create.roblox.com/docs/ui/styling), [editor](https://create.roblox.com/docs/ui/styling/editor), [compatibility](https://create.roblox.com/docs/ui/styling/compatibility), [css-comparisons](https://create.roblox.com/docs/ui/styling/css-comparisons). The SKILL.md holds what these pages don't: the silent failures.

## Instances

| Class | Role |
|---|---|
| `StyleSheet` | holds rules; its **attributes are tokens** (`$Name`). Styles nothing outside the DataModel |
| `StyleRule` | `Selector`, `Priority`, `SetProperties{}` / `SetProperty`, `SetPropertyTransition(s)`, `SelectorError` |
| `StyleLink` | under a `ScreenGui`; `StyleSheet` = the sheet. **One sheet per tree**: a link further in replaces the outer one, and of two under one parent the first counts |
| `StyleDerive` | under a sheet; pulls tokens/rules/themes in from another sheet |
| `StyleQuery` | a named condition that `@Name` selectors wait for |

Style Editor layout (from Roblox's guide, match it so the human can open yours):

```
ReplicatedStorage/Design/
  BaseStyleSheet     engine defaults, derived by StyleSheet; don't delete it
  StyleSheet         your rules
  TokenSheet         attributes = tokens
  Themes/<Group>/<A> one sheet per theme, all with the same attribute names
StarterGui/ScreenGui/StyleLink → Design/StyleSheet
```

Swapping a theme = pointing the derive at another sheet with the same token names.

## Selector grammar (CSS → Roblox)

| CSS | Roblox | Example |
|---|---|---|
| element | class name | `"TextButton"` |
| `.class` | **tag** (CollectionService) | `".ButtonPrimary"` |
| `#id` | instance **Name** | `"#ModalFrame"` |
| `:hover` | GuiState `:Hover`, `:Press` (+ the other GuiState values: Idle, NonInteractable) | `"ImageLabel:Hover"` |
| `a > b` | `>` child | `".MenuContainer > TextButton"` |
| `a b` | `>>` descendant | `".MenuContainer >> TextButton"` |
| `a, b` | `,` list | `"ImageLabel, TextLabel"` |
| `::before` | `::UIComponent` phantom modifier | `"Frame.RoundedCorner20::UICorner"` |
| `@media` | `@Query` built-in or custom | `"@ViewportDisplaySizeSmall Frame"` |
| nesting (SCSS) | nested `StyleRule`s **merge selectors** | child rule `":Hover"` under `"TextButton"` = `TextButton:Hover` |

Compound is fine: `"TextLabel.Tab.Active"`, `".Tab.Active > .Marker"`.

### Queries

```lua
queryCondition.Selector = "::StyleQuery #WideContainer"
queryCondition:SetProperty("MinSize", Vector2.new(400, 0))
queryStyle.Selector = "@WideContainer Frame > TextButton"
```

`StyleQuery` conditions: `AspectRatioRange`, `MaxSize`, `MinSize`, `PreferredInput`, `PreferredTextSize`, `ReducedMotionEnabled`, `ViewportDisplaySize`. Sizes are the parent's, not the screen's.

Built in, with no `::StyleQuery` needed: `@ViewportDisplaySizeSmall` / `Medium` / `Large`, `@PreferredInputTouch` / `Gamepad` / `KeyboardAndMouse`, `@PreferredTextSizeMedium` / `Large` / `Larger` / `Largest`, `@ReducedMotionEnabledTrue` / `False`.

## Tokens, transitions

```lua
sheet:SetAttribute("ButtonBgColor", Color3.fromHex("335FFF"))
rule:SetProperties({ BackgroundColor3 = "$ButtonBgColor" })
rule:SetPropertyTransitions({ BackgroundColor3 = TweenInfo.new(1, Enum.EasingStyle.Cubic, Enum.EasingDirection.Out) })
```

A token is looked up from the sheet its rule is in, then along what that sheet derives from: a deriving sheet can't override a token for the rules of a base sheet. So a token sheet + theme sheets + a rules sheet is the normal split.

## What can be styled (compatibility page)

**GuiObject**: Active, AnchorPoint, AutomaticSize, BackgroundColor, BackgroundColor3, BackgroundTransparency, BorderColor3, BorderMode, BorderSizePixel, ClipsDescendants, Interactable, LayoutOrder, Position, Rotation, Selectable, SelectionOrder, Size, SizeConstraint, Transparency, Visible, ZIndex
**GuiButton**: AutoButtonColor
**TextLabel / TextButton**: Font, FontFace, LineHeight, MaxVisibleGraphemes, OpenTypeFeatures, RichText, Text, TextColor3, TextDirection, TextScaled, TextSize, TextStrokeColor3, TextStrokeTransparency, TextTransparency, TextTruncate, TextWrapped, TextXAlignment, TextYAlignment
**ImageLabel**: Image, ImageColor3, ImageContent, ImageRectOffset, ImageRectSize, ImageTransparency, ResampleMode, ScaleType, SliceCenter, SliceScale, TileSize
**ImageButton**: the above + HoverImage(Content), PressedImage(Content)
**TextBox**: ClearTextOnFocus, MultiLine, PlaceholderColor3, PlaceholderText, ShowNativeInput, TextEditable
**ScrollingFrame**: AutomaticCanvasSize, Bottom/Mid/TopImage(Content), CanvasSize, ElasticBehavior, Horizontal/VerticalScrollBarInset, ScrollBarImageColor3, ScrollBarImageTransparency, ScrollBarThickness, ScrollingDirection, ScrollingEnabled, VerticalScrollBarPosition
**ViewportFrame**: Ambient, ImageColor3, ImageTransparency, LightColor, LightDirection
**InputActionLabel**: FontFace, ImageColor3, ImageTransparency, TextColor3, TextSize, TextTransparency, TextWrapped, TextX/YAlignment
**Path2D**: Closed, Color3, Thickness, Visible, ZIndex (control points/curve shape aren't
stylable, so set those directly; see [path2d.md](../../tart-ui/references/path2d.md)) · **CanvasGroup**: GroupColor3, GroupTransparency

Modifiers (also as `::` phantoms): **UICorner** CornerRadius + per-corner radii · **UIGradient** Color, Enabled, Offset, Rotation, Transparency · **UIPadding** PaddingBottom/Left/Right/Top · **UIShadow** BlurRadius, Color, Offset, Spread, Transparency, ZIndex · **UIStroke** ApplyStrokeMode, Color, Enabled, LineJoinMode, Thickness, Transparency

Layouts (also as `::` phantoms): **UIListLayout** HorizontalFlex, HorizontalPadding, ItemLineAlignment, Padding, VerticalFlex, VerticalPadding, Wraps · **UIGridStyleLayout** FillDirection, HorizontalAlignment, SortOrder, VerticalAlignment · **UIGridLayout** CellPadding, CellSize, FillDirectionMaxCells, StartCorner · **UIPageLayout** Animated, Circular, Easing*, GamepadInputEnabled, Padding, ScrollWheelInputEnabled, TouchInputEnabled, TweenTime

Constraints: **UIAspectRatioConstraint** AspectRatio, AspectType, DominantAxis · **UISizeConstraint** MaxSize, MinSize · **UITextSizeConstraint** Max/MinTextSize · **UIScale** Scale · **UIFlexItem** FlexMode, GrowRatio, ItemLineAlignment, ShrinkRatio

The engine is ahead of this list: `UIStroke`'s `BorderStrokePosition` and `ZIndex` can be styled too. A rule for a property that can't be does nothing, with no error, and `tart.Style.Apply` and `Check` only name those the class doesn't have. So read an unlisted one back with `GetStyled`.

## Editor notes

To tell the user where to look: styled properties show a ⚠ in the Properties window, direct values that override a rule are bold, and right-click → Reset to Default hands one back to the rules. Removing the derive from `Design/StyleSheet` to `BaseStyleSheet` makes unstyled values unpredictable.
