package bruma

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"math"
)

var dotColors = map[Level]color.RGBA{
	Down:    {R: 0xE5, G: 0x48, B: 0x4D, A: 0xFF},
	Waiting: {R: 0xF5, G: 0xA5, B: 0x24, A: 0xFF},
	Up:      {R: 0x30, G: 0xA4, B: 0x6C, A: 0xFF},
}

// Dot 是菜单栏图标：一个实心圆点，颜色看 Level。画 36×36（视网膜屏上清楚），菜单栏按自己的高度缩放。
func Dot(level Level) []byte {
	const size, radius = 36, 11.0
	fill := dotColors[level]
	img := image.NewNRGBA(image.Rect(0, 0, size, size))
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			// 边缘按覆盖的比例给透明度，圆边不起锯齿。
			distance := math.Hypot(float64(x)+0.5-size/2, float64(y)+0.5-size/2)
			cover := math.Max(0, math.Min(1, radius+0.5-distance))
			img.SetNRGBA(x, y, color.NRGBA{R: fill.R, G: fill.G, B: fill.B, A: uint8(cover * 255)})
		}
	}
	var out bytes.Buffer
	_ = png.Encode(&out, img)
	return out.Bytes()
}
