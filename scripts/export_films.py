"""Convert the local game's Smacker clips to browser video."""
from pathlib import Path
import subprocess
import sys


def main(source):
    target = Path(__file__).resolve().parents[1] / "client/public/films"
    films = sorted(path for path in source.iterdir() if path.suffix.lower() == ".smk")
    if not films:
        raise SystemExit("No SMK files found")
    target.mkdir(exist_ok=True)
    for film in films:
        output = target / (film.stem.lower() + ".webm")
        subprocess.run(["ffmpeg", "-n", "-i", str(film), "-c:v", "libvpx-vp9",
                        "-c:a", "libopus", str(output)], check=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
