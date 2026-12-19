export default function BrickWingLogo({ size = 28 }) {
  return (
    <img
      src={`${import.meta.env.BASE_URL}brickwing.png`}
      width={size}
      height={size}
      alt=''
      draggable={false}
    />
  )
}
