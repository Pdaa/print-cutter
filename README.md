# Print Cutter

Cut a 3D model into parts that fit a 256 mm print plate and need little or no support, turned the right way up and packed on print plates.

**Open the app:** https://pdaa.github.io/print-cutter/

## How to use it

1. **Model**: open or drop an STL, OBJ or 3MF file, or pick a sample. Set which side is up and the finished height. Gaps and flipped faces in the mesh are mended for you.
2. **Auto cut**: choose *fit only*, *balanced* or *least support*, set the steepest overhang that prints without support, and press **Auto cut**. *Hide cuts* puts the cuts where parts join, along edges and in sheltered spots; turn it down to save more support instead.
3. **Manual cut**: pick a direction and move the plane with the sliders or by dragging it, or press *Draw a line* and draw across the model. *Move to a hidden spot* shifts the plane to the best hidden place nearby. Then press **Cut here**. A drawn line cuts only the limb it crosses. Click a part first to cut only that one.
4. **Joints**: printed pins, bits of 1.75 mm filament, or flat faces for glue. *Play* is the gap around the pin.
5. **View**: *Assembled*, *Exploded* or *Print plates*. *Overhangs* lights up the faces that need support.
6. **Download** the plates as 3MF, or every part as its own STL. The parts are already turned; keep them that way in your slicer.

Click a part to select it:
- *Join back* undoes the cut that made it.
- *Lay on a face* lets you click the side that should lie on the bed; *Auto turn* goes back to the suggestion.
- *Auto cut this part* cuts only the selected part.

Changing the up axis or the height starts over. **Copy link** saves your settings as a link, but not the model file.
