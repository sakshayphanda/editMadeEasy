"""Bounded PDF, image, font and archive operations. Receives only server-created paths."""
import io
import json
import math
import os
import shutil
from pathlib import Path, PurePosixPath
import sys
import tarfile
import zipfile

MAX_BYTES = 200 * 1024 * 1024
MAX_FILES = 1000

def safe_name(name):
    name = name.replace('\\', '/')
    path = PurePosixPath(name)
    if path.is_absolute() or '..' in path.parts or ':' in name or not path.name:
        raise ValueError('Archive contains unsafe paths.')
    return str(path)

def repack(files, output, fmt, directory=False):
    entries = []
    opened = []
    try:
        if directory:
            root = Path(files[0])
            for path in root.rglob('*'):
                if path.is_symlink():
                    raise ValueError('Archive contains links.')
                if path.is_file():
                    entries.append((safe_name(str(path.relative_to(root))), path.stat().st_size, path))
        elif zipfile.is_zipfile(files[0]):
            source = zipfile.ZipFile(files[0]); opened.append(source)
            for entry in source.infolist():
                if entry.is_dir(): continue
                if entry.flag_bits & 1 or (entry.external_attr >> 16) & 0o170000 == 0o120000:
                    raise ValueError('Encrypted archives and links are not supported.')
                entries.append((safe_name(entry.filename), entry.file_size, lambda e=entry: source.open(e)))
        else:
            source = tarfile.open(files[0], 'r:*'); opened.append(source)
            for entry in source:
                if entry.isdir(): continue
                if not entry.isfile(): raise ValueError('Archive contains links or special files.')
                entries.append((safe_name(entry.name), entry.size, lambda e=entry: source.extractfile(e)))
                if len(entries) > MAX_FILES: raise ValueError('Archive has too many files.')
        if len(entries) > MAX_FILES or sum(e[1] for e in entries) > MAX_BYTES:
            raise ValueError('Archive exceeds the 200 MB / 1,000 file limit.')
        if not entries: raise ValueError('Archive has no files.')
        if len(set(e[0] for e in entries)) != len(entries): raise ValueError('Archive contains duplicate paths.')
        with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) if fmt == 'zip' else tarfile.open(output, 'w') as target:
            for name, size, reader in entries:
                with reader.open('rb') if isinstance(reader, Path) else reader() as stream:
                    data = stream.read(min(size + 1, MAX_BYTES + 1))
                if len(data) != size: raise ValueError('Archive entry has an invalid size.')
                if fmt == 'zip': target.writestr(name, data)
                else:
                    info = tarfile.TarInfo(name); info.size = len(data)
                    target.addfile(info, io.BytesIO(data))
    finally:
        for source in opened: source.close()

def page_indices(value, count):
    if not value.strip(): return list(range(count))
    result = []
    for part in value.split(','):
        bounds = part.strip().split('-')
        if len(bounds) > 2 or not all(v.isdigit() for v in bounds): raise ValueError('Choose pages such as 1-3,5.')
        first, last = int(bounds[0]), int(bounds[-1])
        if first < 1 or last < first or last > count: raise ValueError('Choose page numbers within the PDF.')
        result.extend(range(first-1,last))
        if len(result) > 500: raise ValueError('PDF selection exceeds 500 pages.')
    return list(dict.fromkeys(result))

def compress_pdf(document, source, settings, output):
    mode = settings.get('compressionMode', 'Lossless')
    if mode not in ('Lossless', 'Lossy (balanced)', 'Lossy (text scans, black & white)'):
        raise ValueError('Choose a valid PDF compression mode.')
    target = settings.get('targetKB', 500)
    if type(target) not in (int, float) or target not in (0, 500):
        raise ValueError('Choose a PDF size limit of 500 KB or 0 for no limit.')
    protected = settings.get('losslessPages', '')
    if not isinstance(protected, str):
        raise ValueError('Choose pages such as 1,3 to keep lossless.')
    protected_pages = set(page_indices(protected, len(document))) if protected.strip() else set()
    protected_quality = settings.get('protectedPageQuality', 'Lossless')
    if protected_quality not in ('Lossless', 'Best quality', 'Size priority (keep color)'):
        raise ValueError('Choose a valid quality for selected pages.')
    limit = target * 1000
    if limit and Path(source).stat().st_size < limit:
        shutil.copyfile(source, output)
        return
    document.save(output, garbage=4, deflate=True, deflate_images=True, deflate_fonts=True)
    if (limit and Path(output).stat().st_size < limit) or (not limit and mode == 'Lossless'):
        return
    if mode != 'Lossless':
        import fitz
        from PIL import Image
        best_size = Path(output).stat().st_size
        # Use the largest placement of shared images, including rotated placements.
        display_sizes = {}
        for page in document:
            for xref in {image[0] for image in page.get_images(full=True)}:
                for _, transform in page.get_image_rects(xref, transform=True):
                    width, height = math.hypot(transform.a, transform.b), math.hypot(transform.c, transform.d)
                    if width > 0 and height > 0 and math.isfinite(width + height):
                        previous = display_sizes.get(xref, (0, 0))
                        display_sizes[xref] = (max(width, previous[0]), max(height, previous[1]))
        # Retry from the source; keep JPEG quality >=65 and never go below 150 DPI.
        passes = [(None, 90), (None, 85), (None, 80), (200, 85), (170, 85), (150, 85), (150, 80), (150, 75), (150, 70), (150, 65)] if limit else [(None, 90)]
        passes = [(dpi, quality, False, False) for dpi, quality in passes]
        if mode == 'Lossy (text scans, black & white)':
            passes += [(150, 65, True, False), (120, 70, True, False), (120, 60, True, False), (100, 65, True, False), (100, 60, True, False), (150, 65, True, True), (120, 65, True, True), (100, 65, True, True)] if limit else [(150, 70, True, True)]
        if limit and protected_pages and protected_quality == 'Size priority (keep color)':
            text_scan = mode == 'Lossy (text scans, black & white)'
            passes += [(dpi, quality, text_scan, text_scan) for dpi, quality in [(120, 75), (120, 65), (100, 65), (100, 55), (100, 50)]]
        for dpi, quality, grayscale, monochrome in passes:
            with fitz.open(source) as candidate:
                if candidate.needs_pass:
                    candidate.authenticate(settings.get('password', ''))
                images = [(page.number, image) for page in candidate for image in page.get_images(full=True)]
                masks = {image[1] for _, image in images if image[1]}
                protected_images = {image[0] for page_number, image in images if page_number in protected_pages}
                seen = set()
                for page_number, image in images:
                    xref, mask, width, height = image[:4]
                    is_protected = xref in protected_images
                    if xref in seen or (is_protected and protected_quality == 'Lossless') or xref in masks or mask or width * height > 40_000_000:
                        continue
                    seen.add(xref)
                    minimum_dpi = 150 if protected_quality == 'Best quality' else 100
                    image_dpi = max(minimum_dpi, dpi) if is_protected and dpi else dpi
                    image_quality = max(85, quality) if is_protected and protected_quality == 'Best quality' else quality
                    if not is_protected and mode == 'Lossy (balanced)':
                        image_dpi = max(150, dpi) if dpi else dpi
                        image_quality = max(65, quality)
                    image_grayscale = grayscale and not is_protected
                    image_monochrome = monochrome and not is_protected
                    # Preserve stencil masks and color-key transparency too.
                    if candidate.xref_get_key(xref, 'ImageMask')[1] == 'true' or candidate.xref_get_key(xref, 'Mask')[0] != 'null':
                        continue
                    extracted = candidate.extract_image(xref)
                    if not extracted:
                        continue
                    try:
                        with Image.open(io.BytesIO(extracted['image'])) as original:
                            if 'A' in original.getbands() or 'transparency' in original.info:
                                continue
                            with original.convert('L' if image_grayscale or original.mode == 'L' else 'RGB') as reduced:
                                if image_dpi and xref in display_sizes:
                                    displayed_width, displayed_height = display_sizes[xref]
                                    scale = min(1, max(displayed_width * image_dpi / 72 / width, displayed_height * image_dpi / 72 / height))
                                    reduced.thumbnail((math.ceil(width * scale), math.ceil(height * scale)), Image.Resampling.LANCZOS)
                                encoded = io.BytesIO()
                                if image_monochrome:
                                    # Explicit text-scan mode: remove paper shading without dithering.
                                    with reduced.point(lambda value: 255 if value > 180 else 0, mode='1') as binary:
                                        binary.save(encoded, 'PNG', optimize=True)
                                else:
                                    reduced.save(encoded, 'JPEG', quality=image_quality, optimize=True)
                    except OSError:
                        continue
                    if len(encoded.getvalue()) < len(candidate.xref_stream_raw(xref)):
                        candidate[page_number].replace_image(xref, stream=encoded.getvalue())
                trial = str(output) + '.trial.pdf'
                try:
                    candidate.save(trial, garbage=4, deflate=True, deflate_images=True, deflate_fonts=True)
                    if Path(trial).stat().st_size < best_size:
                        best_size = Path(trial).stat().st_size
                        os.replace(trial, output)
                finally:
                    Path(trial).unlink(missing_ok=True)
            if limit and best_size < limit:
                return
        if not limit:
            return
    Path(output).unlink(missing_ok=True)
    if mode != 'Lossless':
        suggestion = 'Choose Lossy (text scans, black & white), split the PDF, or choose no size limit.' if mode == 'Lossy (balanced)' else 'Try splitting it into fewer pages or choose no size limit.'
        if protected_pages and protected_quality == 'Lossless':
            suggestion = 'Selected pages remain lossless. Try Best quality for selected pages, split the PDF, or choose no size limit.'
        elif protected_pages and protected_quality == 'Best quality':
            suggestion = 'Try Size priority (keep color) for selected pages, split the PDF, or choose no size limit.'
        raise ValueError(f'PDF could not be reduced to under 500 KB with these quality settings. Smallest result: {math.ceil(best_size / 1000)} KB. {suggestion}')
    raise ValueError('PDF could not be reduced to under 500 KB with lossless compression. Original quality is preserved. Try splitting it into fewer pages or choose no size limit.')

def pdf_tool(id, files, settings, output):
    import fitz
    from pypdf import PdfReader, PdfWriter
    password = settings.get('password', '')
    if id in ['jpg-to-pdf', 'png-to-pdf']:
        from PIL import Image, ImageOps
        images = []
        try:
            for file in files:
                with Image.open(file) as image:
                    image = ImageOps.exif_transpose(image).convert('RGB')
                    if image.width * image.height > 40_000_000: raise ValueError('Choose images under 40 megapixels.')
                    images.append(image)
            images[0].save(output, 'PDF', save_all=True, append_images=images[1:])
        finally:
            for image in images: image.close()
        return
    if id in ['split','merge','unlock','protect','rotate']:
        writer = PdfWriter()
        total = 0
        for file in files:
            reader = PdfReader(file)
            if reader.is_encrypted and not reader.decrypt(password): raise ValueError('PDF password is incorrect or required.')
            total += len(reader.pages)
            if total > 500: raise ValueError('PDF operations support up to 500 pages.')
            selected = page_indices(settings.get('pages',''),len(reader.pages))
            for index,page in enumerate(reader.pages):
                if id == 'split' and index not in selected: continue
                if id == 'rotate' and index in selected: page.rotate(int(settings['rotation']))
                writer.add_page(page)
        if id == 'protect':
            if not password: raise ValueError('Enter a password for the PDF.')
            writer.encrypt(password, algorithm='AES-256')
        with open(output,'wb') as stream: writer.write(stream)
        return
    with fitz.open(files[0]) as document:
        if document.needs_pass and not document.authenticate(password): raise ValueError('PDF is encrypted. Unlock it first.')
        if len(document) > 500: raise ValueError('PDF operations support up to 500 pages.')
        if id == 'compress':
            compress_pdf(document, files[0], settings, output)
        elif id == 'page-numbers':
            for i,page in enumerate(document):
                box=page.rect
                page.insert_textbox(fitz.Rect(0,box.height-28,box.width,box.height-8),str(i+1),fontsize=10,align=1,color=(0,0,0))
            document.save(output,garbage=4,deflate=True)
        elif id in ['to-jpg','to-png']:
            if len(document)>100: raise ValueError('PDF image export supports up to 100 pages.')
            fmt = 'jpg' if id=='to-jpg' else 'png'
            total=0
            with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
                for i,page in enumerate(document):
                    if page.rect.width*page.rect.height*4>40_000_000: raise ValueError('PDF page dimensions exceed the image export limit.')
                    data=page.get_pixmap(matrix=fitz.Matrix(2,2),alpha=False).tobytes(fmt)
                    total+=len(data)
                    if total>MAX_BYTES: raise ValueError('PDF image export exceeds 200 MB.')
                    archive.writestr(f'page-{i+1}.{fmt}',data)
        elif id == 'to-html':
            with open(output,'w',encoding='utf8') as stream:
                stream.write('<!doctype html><html><head><meta charset="utf-8"><title>Converted PDF</title></head><body>')
                for page in document: stream.write(page.get_text('html'))
                stream.write('</body></html>')
        elif id == 'to-word':
            from docx import Document
            result=Document()
            has_text=False
            for i,page in enumerate(document):
                if i: result.add_page_break()
                for line in page.get_text(sort=True).splitlines():
                    result.add_paragraph(line)
                    has_text=has_text or bool(line.strip())
            if not has_text: raise ValueError('Scanned PDFs require OCR before conversion to editable text.')
            result.save(output)
        elif id == 'to-excel':
            from openpyxl import Workbook
            result=Workbook();result.remove(result.active)
            for index,page in enumerate(document):
                tables=page.find_tables().tables
                for n,table in enumerate(tables):
                    sheet=result.create_sheet(f'Page {index+1} Table {n+1}')
                    for row in table.extract():
                        # Keep untrusted extracted strings as data, never Excel formulas.
                        sheet.append([("'"+cell if isinstance(cell,str) and cell.startswith(('=','+','-','@')) else cell) for cell in row])
            if not result.sheetnames: raise ValueError('No tables were detected. Scans require OCR first.')
            result.save(output)
        else: raise ValueError('Unknown PDF operation.')

def main(job):
    group,id,files,settings,output = (job[key] for key in ['group','id','files','settings','output'])
    fmt=settings['format']
    if group=='pdf': pdf_tool(id,files,settings,output)
    elif id=='image':
        from PIL import Image, ImageOps
        Image.MAX_IMAGE_PIXELS=40_000_000
        with Image.open(files[0]) as source:
            image=ImageOps.exif_transpose(source)
            if image.width*image.height>40_000_000: raise ValueError('Choose an image under 40 megapixels.')
            if fmt in ['jpg','bmp']:
                rgba=image.convert('RGBA');background=Image.new('RGB',image.size,'white');background.paste(rgba,mask=rgba.getchannel('A'));image=background
            elif fmt=='gif': image=image.convert('RGBA')
            image.save(output,format={'jpg':'JPEG','tiff':'TIFF'}.get(fmt,fmt.upper()))
    elif id=='font':
        from fontTools.ttLib import TTFont
        font=TTFont(files[0])
        if fmt=='native':
            fmt='otf' if font.sfntVersion=='OTTO' else 'ttf'
            output=str(Path(output).with_suffix('.'+fmt));font.flavor=None
        else: font.flavor=fmt
        font.save(output);font.close()
    elif id in ['archive','pack-directory']:
        repack(files,output,fmt,id=='pack-directory')
    else: raise ValueError('Unknown file operation.')
    print(json.dumps({'path':output,'format':fmt}))

if __name__=='__main__':
    try:
        main(json.loads(Path(sys.argv[1]).read_text()))
    except Exception as error:
        print(str(error),file=sys.stderr)
        sys.exit(1)
